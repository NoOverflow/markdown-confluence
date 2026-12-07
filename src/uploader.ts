import axios, { AxiosInstance } from "axios";
import * as fs from "fs";
import * as path from "path";
import { Config } from "./config.js";
import { convertMarkdown } from "./converter.js";
import { buildAuthHeaders, authErrorMessage, installRetryOn429, isConfluenceCloud } from "./auth.js";

export interface PageNode {
  /** Absolute path to the file or folder */
  fsPath: string;
  /** Display name / page title (derived from filename or frontmatter) */
  title: string;
  /** Confluence page ID once created/found */
  confluenceId?: string;
  children: PageNode[];
  /** undefined = folder-only node (no .md file), string = path to .md file */
  markdownFile?: string;
}

class TitleConflictError extends Error {
  constructor(title: string, page: ConfluencePageResult) {
    const location = (page.ancestors ?? []).map((a) => a.title ?? a.id).join(" > ");
    super(`"${title}" already exists outside the parent page: page ID ${page.id}, under ${location || "the space root"}`);
  }
}

const CANDIDATE_API_PATHS = ["/wiki/rest/api", "/rest/api"];

export class ConfluenceUploader {
  private client: AxiosInstance;
  private apiBase = "/wiki/rest/api";

  constructor(private config: Config) {
    this.client = axios.create({
      baseURL: config.baseUrl.replace(/\/$/, ""),
      headers: {
        ...buildAuthHeaders(config),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      // Never follow redirects — SSO-protected instances redirect to a login
      // page on auth failure, which axios would silently follow to a 200 HTML
      // response. We want the raw 3xx/401 so we can surface a useful error.
      maxRedirects: 0,
      validateStatus: (status) => status < 300,
    });

    installRetryOn429(this.client);

    // Intercept auth failures and emit a clear, actionable message
    this.client.interceptors.response.use(undefined, (err) => {
      const status: number | undefined = err?.response?.status;
      if (status === 401 || status === 403 || (status && status >= 300 && status < 400)) {
        throw new Error(authErrorMessage(config, status));
      }
      throw err;
    });
  }

  private async detectApiBase(): Promise<string> {
    for (const candidate of CANDIDATE_API_PATHS) {
      const response = await this.client.get(`${candidate}/space`, {
        params: { limit: 1 },
        validateStatus: (s) => s < 400,
      });
      if (response.status === 200) {
        console.log(`Detected API path: ${candidate}`);
        return candidate;
      }
    }
    throw new Error(
      `Could not find the Confluence REST API. Tried: ${CANDIDATE_API_PATHS.join(", ")}.\n` +
      `Check that baseUrl is correct and your credentials are valid.`
    );
  }

  async publish(dryRun = false): Promise<void> {
    const contentDir = path.resolve(process.cwd(), this.config.contentDir);
    if (!fs.existsSync(contentDir)) {
      throw new Error(`Content directory not found: ${contentDir}`);
    }

    if (!dryRun) {
      this.apiBase = await this.detectApiBase();
    }

    console.log(`Scanning ${contentDir} ...`);
    const tree = buildPageTree(contentDir);

    if (tree.length === 0) {
      console.log("No markdown files found.");
      return;
    }

    // Check every title before the first write, so a conflict never leaves a
    // half-published tree.
    await this.checkTitleConflicts(tree, dryRun);

    for (const node of tree) {
      await this.publishNode(node, this.config.parentPageId, dryRun);
    }
  }

  private async checkTitleConflicts(tree: PageNode[], dryRun: boolean): Promise<void> {
    const conflicts: string[] = [];
    const seen = new Map<string, string>();

    const visit = async (node: PageNode): Promise<void> => {
      const title = node.markdownFile
        ? convertMarkdown(fs.readFileSync(node.markdownFile, "utf-8"), node.title).title
        : node.title;
      const source = node.markdownFile ?? node.fsPath;
      const key = title.toLowerCase();
      const other = seen.get(key);

      if (other) {
        conflicts.push(`"${title}" is used by both ${other} and ${source}`);
      } else {
        seen.set(key, source);
        if (!dryRun) {
          try {
            await this.findPage(title);
          } catch (err) {
            if (!(err instanceof TitleConflictError)) throw err;
            conflicts.push(`${err.message} (from ${source})`);
          }
        }
      }

      for (const child of node.children) await visit(child);
    };

    for (const node of tree) await visit(node);

    if (conflicts.length > 0) {
      throw new Error(
        `Page titles must be unique in a Confluence space. Nothing was published.\n` +
          conflicts.map((c) => `  - ${c}`).join("\n") +
          `\nChange the title in the frontmatter, or move the existing page under the parent page.`
      );
    }
  }

  private async publishNode(
    node: PageNode,
    parentId: string,
    dryRun: boolean
  ): Promise<void> {
    let pageId: string;

    if (node.markdownFile) {
      const raw = fs.readFileSync(node.markdownFile, "utf-8");
      const { title, body, localAssets } = convertMarkdown(raw, node.title);
      node.title = title;

      const markdownDir = path.dirname(node.markdownFile);
      const assetPaths = localAssets
        .map((rel) => path.resolve(markdownDir, rel))
        .filter(fs.existsSync);

      if (dryRun) {
        console.log(`[dry-run] Would publish: "${title}" (parent: ${parentId})`);
        if (assetPaths.length) {
          console.log(`[dry-run] Would upload ${assetPaths.length} asset(s): ${assetPaths.map((p) => path.basename(p)).join(", ")}`);
        }
        pageId = `dry-run-${node.title}`;
      } else {
        pageId = await this.upsertPage(title, body, parentId);
        console.log(`Published: "${title}" → page ID ${pageId}`);
        if (assetPaths.length) {
          await this.uploadAttachments(pageId, assetPaths);
        }
      }
    } else {
      // Folder node — create a blank container page
      if (dryRun) {
        console.log(`[dry-run] Would create folder page: "${node.title}" (parent: ${parentId})`);
        pageId = `dry-run-${node.title}`;
      } else {
        pageId = await this.upsertPage(node.title, "", parentId);
        console.log(`Created folder page: "${node.title}" → page ID ${pageId}`);
      }
    }

    node.confluenceId = pageId;

    for (const child of node.children) {
      await this.publishNode(child, pageId, dryRun);
    }
  }

  private async upsertPage(
    title: string,
    body: string,
    parentId: string
  ): Promise<string> {
    const existing = await this.findPage(title);

    if (existing) {
      await this.updatePage(existing.id, title, body, existing.version);
      return existing.id;
    }

    return this.createPage(title, body, parentId);
  }

  /**
   * Finds the page with this title under the configured parent page. Throws if
   * the title belongs to a page elsewhere in the space: that page is not ours,
   * so we must never update it.
   */
  private async findPage(
    title: string
  ): Promise<{ id: string; version: number } | null> {
    const response = await this.client.get(`${this.apiBase}/content`, {
      params: {
        title,
        spaceKey: this.config.spaceKey,
        expand: "version,ancestors",
      },
    });

    const results: ConfluencePageResult[] = response.data?.results ?? [];
    const rootId = String(this.config.parentPageId);
    const match = results.find(
      (r) => r.id === rootId || r.ancestors?.some((a) => a.id === rootId)
    );

    if (match) {
      return { id: match.id, version: match.version.number };
    }

    if (results.length > 0) {
      throw new TitleConflictError(title, results[0]);
    }

    return null;
  }

  private async createPage(
    title: string,
    body: string,
    parentId: string
  ): Promise<string> {
    const response = await this.client.post(`${this.apiBase}/content`, {
      type: "page",
      title,
      space: { key: this.config.spaceKey },
      ancestors: [{ id: parentId }],
      ...(isConfluenceCloud(this.config.baseUrl)
        ? { metadata: { properties: { editor: { value: "v2" } } } }
        : {}),
      body: {
        storage: {
          value: body,
          representation: "storage",
        },
      },
    });
    return response.data.id as string;
  }

  private async updatePage(
    pageId: string,
    title: string,
    body: string,
    currentVersion: number
  ): Promise<void> {
    await this.client.put(`${this.apiBase}/content/${pageId}`, {
      type: "page",
      title,
      body: {
        storage: {
          value: body,
          representation: "storage",
        },
      },
      version: { number: currentVersion + 1 },
    });
  }

  private async uploadAttachments(
    pageId: string,
    assetPaths: string[]
  ): Promise<void> {
    for (const filePath of assetPaths) {
      const filename = path.basename(filePath);
      const existingId = await this.findAttachment(pageId, filename);

      const formData = new FormData();
      const fileBuffer = fs.readFileSync(filePath);
      formData.append(
        "file",
        new Blob([fileBuffer]),
        filename
      );

      // Unset Content-Type so axios lets FormData set it with the correct
      // multipart boundary. X-Atlassian-Token bypasses Confluence's CSRF check.
      const attachmentHeaders = {
        "Content-Type": undefined,
        "X-Atlassian-Token": "no-check",
      };

      if (existingId) {
        await this.client.post(
          `${this.apiBase}/content/${pageId}/child/attachment/${existingId}/data`,
          formData,
          { headers: attachmentHeaders }
        );
        console.log(`  Updated attachment: ${filename}`);
      } else {
        await this.client.post(
          `${this.apiBase}/content/${pageId}/child/attachment`,
          formData,
          { headers: attachmentHeaders }
        );
        console.log(`  Uploaded attachment: ${filename}`);
      }
    }
  }

  private async findAttachment(
    pageId: string,
    filename: string
  ): Promise<string | null> {
    const response = await this.client.get(
      `${this.apiBase}/content/${pageId}/child/attachment`,
      { params: { filename } }
    );
    const results: Array<{ id: string }> = response.data?.results ?? [];
    return results.length > 0 ? results[0].id : null;
  }
}

// ---------------------------------------------------------------------------
// File-system tree builder
// ---------------------------------------------------------------------------

function buildPageTree(dir: string): PageNode[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const nodes: PageNode[] = [];

  const mdFiles = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name);

  const subdirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name);

  // Each .md file becomes a page node
  for (const filename of mdFiles) {
    const fsPath = path.join(dir, filename);
    const baseName = filename.replace(/\.md$/, "");
    nodes.push({
      fsPath,
      title: titleFromFilename(baseName),
      markdownFile: fsPath,
      children: [],
    });
  }

  // Each subdirectory becomes a folder page with children
  for (const subdir of subdirs) {
    const subdirPath = path.join(dir, subdir);
    const children = buildPageTree(subdirPath);
    if (children.length === 0) continue; // skip empty directories

    // If there's an index.md inside the folder, use it as the folder page content
    const indexNode = children.find(
      (c) => c.markdownFile?.endsWith("index.md")
    );

    if (indexNode) {
      indexNode.title = titleFromFilename(subdir);
      indexNode.children = children.filter((c) => c !== indexNode);
      nodes.push(indexNode);
    } else {
      nodes.push({
        fsPath: subdirPath,
        title: titleFromFilename(subdir),
        children,
      });
    }
  }

  return nodes;
}

function titleFromFilename(name: string): string {
  return name
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Internal types
// ---------------------------------------------------------------------------

interface ConfluencePageResult {
  id: string;
  title: string;
  version: { number: number };
  ancestors?: Array<{ id: string; title?: string }>;
}
