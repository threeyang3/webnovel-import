import { hasNoAuthors, matchesTitle, matchesWork } from './matching';
import { providerName, getSourceAdapter } from './sources';
import { App, TFile, getFrontMatterInfo, normalizePath, parseYaml, requestUrl, stringifyYaml } from 'obsidian';
import { getSources, isCoreManaged, upsertFrontmatter } from './merge';
import { decodeHtmlBytes, parseBookUrl, parseSourceHtml } from './sources';
import { BookRef, ImportSettings, SourceMetadata, sourceKey } from './types';
import { isHttpUrl, manualFrontmatter, normalizeManualWork, type ManualWorkDraft } from './manual-work';

export interface ImportResult {
  file: TFile;
  created: boolean;
  adopted: string[];
  preserved: string[];
  warnings: string[];
}

interface ImportOptions { createSeparate?: boolean; requireExistingSource?: boolean }
const coverExtensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif',
};

export function folderPath(value: string): string {
  const path = value.trim().replace(/\\/g, '/');
  if (path.startsWith('/') || /[:*?"<>|\u0000-\u001f]/.test(path) || path.split('/').some(p => p === '..' || p === '.')) {
    throw new Error('请填写 Vault 内的相对目录，例如 网文 或 _assets/webnovel-import。');
  }
  return path ? normalizePath(path) : '';
}

function fileStem(value: string): string {
  const stem = Array.from(value.replace(/[\\/:*?"<>|\u0000-\u001f#^[\]]/g, ' ').trim()).slice(0, 100).join('').replace(/[. ]+$/, '');
  return stem || '未命名作品';
}

function hash(value: string): string {
  let result = 2166136261;
  for (let i = 0; i < value.length; i++) result = Math.imul(result ^ value.charCodeAt(i), 16777619);
  return (result >>> 0).toString(16);
}

function markdownText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[\\`*_[\]#]/g, '\\$&');
}

export class Importer {
  private queue: Promise<unknown> = Promise.resolve();
  // Bridge writes until Obsidian replaces the cached frontmatter for that file.
  private pending = new WeakMap<TFile, { before?: Record<string, unknown>; saved: Record<string, unknown> }>();

  constructor(private app: App, private settings: () => ImportSettings) {}

  async fetch(input: string): Promise<SourceMetadata> {
    const ref = parseBookUrl(input);
    const name = providerName(ref.provider);
    const recovery = getSourceAdapter(ref.provider).recoveryHint;
    const response = await requestUrl({ url: ref.url, headers: { Accept: 'text/html' }, throw: false }).catch((error: unknown) => {
      throw new Error(`未能连接${name}：${error instanceof Error ? error.message : String(error)}。${recovery}`);
    });
    if (response.status !== 200) {
      let reason = '未获得可解析的作品页';
      if ([404, 410].includes(response.status)) reason = '此链接的公开页面未找到或已移除，请核对链接';
      if ([202, 401, 403, 429].includes(response.status)) reason = '普通请求可能受访问限制';
      throw new Error(`${name}返回 HTTP ${response.status}，${reason}。${recovery}`);
    }
    const contentType = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1];
    const html = ref.provider === 'jjwxc' ? decodeHtmlBytes(response.arrayBuffer, contentType) : response.text;
    return parseSourceHtml(html, ref, 'remote');
  }

  import(metadata: SourceMetadata, target?: TFile, options: ImportOptions = {}): Promise<ImportResult> {
    const submitted = structuredClone(metadata);
    return this.enqueue(() => this.write(submitted, target, options));
  }

  private enqueue<T>(write: () => Promise<T>): Promise<T> {
    const next = this.queue.then(write);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private cachedFrontmatter(file: TFile): Record<string, unknown> | undefined {
    const cached = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const pending = this.pending.get(file);
    if (pending && cached === pending.before) return pending.saved;
    this.pending.delete(file);
    return cached;
  }

  prepareManual(draft: ManualWorkDraft): ManualWorkDraft {
    const result = normalizeManualWork(draft);
    if (!result.cover || isHttpUrl(result.cover)) return result;
    const path = folderPath(result.cover);
    if (!/\.(?:jpe?g|png|gif|webp|avif|bmp|svg)$/i.test(path) ||
        !(this.app.vault.getAbstractFileByPath(path) instanceof TFile)) {
      throw new Error('封面请填写 Vault 内已存在的图片路径，或完整的 HTTP 或 HTTPS 图片地址。');
    }
    return { ...result, cover: path };
  }

  previewManualMatches(draft: ManualWorkDraft): TFile[] {
    const authors = draft.authors ?? [];
    return this.app.vault.getMarkdownFiles().filter(file => {
      const local = this.cachedFrontmatter(file);
      return local?.type === 'work' && local.media === 'webnovel' &&
        (matchesWork(local, { title: draft.title, authors }) ||
          ((hasNoAuthors(local.authors) || !authors.length) && matchesTitle(local.title, draft.title)));
    }).sort((a, b) => a.path.localeCompare(b.path));
  }

  async createManual(draft: ManualWorkDraft, options: { createSeparate?: boolean } = {}): Promise<TFile> {
    const prepared = this.prepareManual(draft);
    const { createSeparate } = options;
    return this.enqueue(async () => {
      if (this.previewManualMatches(prepared).length && !createSeparate) {
        throw new Error('发现可能已存在的作品，请选择打开已有作品或确认独立创建。');
      }
      const folder = folderPath(this.settings().outputFolder);
      await this.ensureFolder(folder);
      const base = `${folder ? `${folder}/` : ''}${fileStem(prepared.title)}`;
      let path = `${base}.md`;
      for (let suffix = 2; this.app.vault.getAbstractFileByPath(path); suffix++) path = `${base} (${suffix}).md`;
      path = normalizePath(path);
      const fm = manualFrontmatter(this.prepareManual(prepared), `work-${crypto.randomUUID()}`);
      const cover = typeof fm.cover === 'string' && !isHttpUrl(fm.cover)
        ? this.app.vault.getAbstractFileByPath(fm.cover) : undefined;
      const coverLink = cover instanceof TFile ? `!${this.app.fileManager.generateMarkdownLink(cover, path, undefined, '封面')}` : undefined;
      const file = await this.app.vault.create(path, `---\n${stringifyYaml(fm)}---\n\n${this.initialBody(fm, undefined, coverLink)}`);
      this.pending.set(file, { saved: fm });
      return file;
    });
  }

  sources(file: TFile): SourceMetadata[] {
    return getSources(this.cachedFrontmatter(file) ?? {});
  }

  /** Exact source ownership takes precedence over title/author candidates. */
  previewMatches(metadata: SourceMetadata): { exact?: TFile; candidates: TFile[]; warnings: string[] } {
    const warnings: string[] = [];
    const exact: TFile[] = [];
    const candidates: TFile[] = [];
    const key = sourceKey(metadata);
    for (const file of this.app.vault.getMarkdownFiles()) {
      const local = this.cachedFrontmatter(file);
      if (!local) continue;
      let sources: SourceMetadata[];
      try {
        sources = getSources(local);
      } catch {
        const state = local.webnovel_import;
        const raw = state && typeof state === 'object' && 'sources' in state ? state.sources : undefined;
        if (Array.isArray(raw) && raw.some(s => s?.provider === metadata.provider && s?.id === metadata.id)) {
          if (isCoreManaged(state)) throw new Error(`${file.path} 已由 Media Core 托管。请把采集结果导出到 Media Core。`);
          throw new Error(`${file.path} 已记录此来源，但插件数据格式不兼容或有误；请先检查该文件。`);
        }
        if (!isCoreManaged(state)) warnings.push(`${file.path} 的来源区格式不兼容，未参与本次自动去重检查。`);
        continue;
      }
      if (sources.some(source => sourceKey(source) === key)) {
        exact.push(file);
      } else if (matchesWork(local, metadata) ||
        (local.type === 'work' && local.media === 'webnovel' && !sources.length &&
          hasNoAuthors(local.authors) && matchesTitle(local.title, metadata.title))) {
        candidates.push(file);
      }
    }
    if (exact.length > 1) throw new Error(`同一来源已关联多个文件，请先整理：${exact.map(f => f.path).join('；')}`);
    if (exact[0]) return { exact: exact[0], candidates: [], warnings };
    return { candidates: candidates.sort((a, b) => a.path.localeCompare(b.path)), warnings };
  }

  private async ensureFolder(path: string): Promise<void> {
    if (!path) return;
    let partial = '';
    for (const segment of path.split('/')) {
      partial = partial ? `${partial}/${segment}` : segment;
      const existing = this.app.vault.getAbstractFileByPath(partial);
      if (existing instanceof TFile) throw new Error(`目录位置已有同名文件：${partial}`);
      if (!existing) await this.app.vault.createFolder(partial);
    }
  }

  private async cover(metadata: SourceMetadata, warnings: string[], confirmDestination: () => void): Promise<string | undefined> {
    if (!metadata.cover_url || !this.settings().downloadCovers) return metadata.cover_url;
    const fallback = (error: unknown) => {
      warnings.push(`封面未下载，保留原始图片链接：${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    };
    let path: string;
    let bytes: ArrayBuffer;
    try {
      const folder = folderPath(this.settings().coverFolder);
      const base = normalizePath(`${folder ? `${folder}/` : ''}${metadata.provider}-${metadata.id}-${hash(metadata.cover_url)}`);
      for (const extension of Object.values(coverExtensions)) {
        const path = `${base}.${extension}`;
        if (this.app.vault.getAbstractFileByPath(path) instanceof TFile) return path;
      }
      const response = await requestUrl({ url: metadata.cover_url, throw: false });
      const mime = Object.entries(response.headers).find(([key]) => key.toLowerCase() === 'content-type')?.[1].split(';')[0].trim().toLowerCase();
      const ext = coverExtensions[mime ?? ''];
      if (response.status !== 200 || !ext) throw new Error('封面响应不是支持的图片');
      await this.ensureFolder(folder);
      path = `${base}.${ext}`;
      const existing = this.app.vault.getAbstractFileByPath(path);
      if (existing instanceof TFile) return path;
      if (existing) throw new Error('封面位置被同名目录占用');
      bytes = response.arrayBuffer;
    } catch (error) { return fallback(error); }

    confirmDestination();
    try {
      await this.app.vault.createBinary(path, bytes);
      return path;
    } catch (error) { return fallback(error); }
  }

  private planWrite(metadata: SourceMetadata, explicitTarget: TFile | undefined, createSeparate = false) {
    if (explicitTarget && this.app.vault.getAbstractFileByPath(explicitTarget.path) !== explicitTarget) {
      throw new Error('目标笔记已移动或删除，请重新选择。');
    }
    const plan = this.previewMatches(metadata);
    if (createSeparate && plan.exact) throw new Error(`此来源已关联 ${plan.exact.path}，请重新预览。`);
    if (explicitTarget && plan.exact && plan.exact !== explicitTarget) {
      throw new Error(`此来源已经关联 ${plan.exact.path}，本次未改动其他文件。`);
    }
    const target = explicitTarget ?? plan.exact;
    if (!target && plan.candidates.length && !createSeparate) {
      throw new Error(`发现可能已存在的作品，请单独预览并选择关联或独立创建：${plan.candidates.map(f => f.path).join('；')}`);
    }
    return { target, exact: plan.exact, warnings: plan.warnings };
  }

  private async write(metadata: SourceMetadata, explicitTarget: TFile | undefined,
    { createSeparate, requireExistingSource }: ImportOptions): Promise<ImportResult> {
    if (!metadata.title.trim()) throw new Error('请填写作品标题。');
    const plan = this.planWrite(metadata, explicitTarget, createSeparate);
    const { target } = plan;
    const warnings = [...metadata.warnings, ...plan.warnings];
    const confirmDestination = () => {
      // Sync or another plugin may change ownership during folder creation or a cover download.
      if (this.planWrite(metadata, explicitTarget, createSeparate).target !== target) {
        throw new Error('此来源的归属已变化，请重新预览后保存。');
      }
    };
    // Refreshes and exact matches may only update a source the note still owns.
    const checkTarget = (frontmatter: Record<string, unknown>) => {
      const sources = getSources(frontmatter);
      if ((requireExistingSource || plan.exact) && !sources.some(source => sourceKey(source) === sourceKey(metadata))) {
        throw new Error('目标笔记已移除此来源，请重新预览后选择关联目标。');
      }
    };
    const options = { uid: `work-${crypto.randomUUID()}`, summaryLength: this.settings().summaryLength };
    let useCover = Boolean(metadata.cover_url);
    if (target) {
      // A handoff can update the note before Obsidian refreshes its metadata cache.
      let current: Record<string, unknown>;
      if (typeof getFrontMatterInfo === 'function') {
        const info = getFrontMatterInfo(await this.app.vault.read(target));
        current = info.exists ? parseYaml(info.frontmatter) ?? {} : {};
      } else {
        current = this.cachedFrontmatter(target) ?? {}; // Obsidian 1.5.0–1.5.6.
      }
      checkTarget(current);
      if (useCover) useCover = upsertFrontmatter(current, metadata, options).adopted.includes('cover');
    }
    const cover = useCover ? await this.cover(metadata, warnings, confirmDestination) : undefined;
    let adopted: string[] = [];
    let preserved: string[] = [];
    if (target) {
      confirmDestination();
      const before = this.app.metadataCache.getFileCache(target)?.frontmatter;
      let saved!: Record<string, unknown>;
      await this.app.fileManager.processFrontMatter(target, frontmatter => {
        checkTarget(frontmatter);
        const localCover = typeof frontmatter.cover === 'string' && !/^https?:\/\//i.test(frontmatter.cover)
          && this.app.vault.getAbstractFileByPath(frontmatter.cover) instanceof TFile ? frontmatter.cover : undefined;
        const retainedCover = !cover && useCover && localCover ? localCover : cover;
        const result = upsertFrontmatter(frontmatter, metadata, { ...options, cover: retainedCover });
        Object.assign(frontmatter, result.frontmatter);
        saved = result.frontmatter;
        adopted = result.adopted;
        preserved = result.preserved;
      });
      this.pending.set(target, { before, saved });
      return { file: target, created: false, adopted, preserved, warnings };
    }

    const result = upsertFrontmatter({}, metadata, { ...options, cover });
    const folder = folderPath(this.settings().outputFolder);
    await this.ensureFolder(folder);
    confirmDestination();
    const base = `${folder ? `${folder}/` : ''}${fileStem(metadata.title)}`;
    let path = `${base}.md`;
    if (this.app.vault.getAbstractFileByPath(path)) path = `${base} (${metadata.provider}-${metadata.id}).md`;
    for (let suffix = 2; this.app.vault.getAbstractFileByPath(path); suffix++) path = `${base} (${metadata.provider}-${metadata.id}-${suffix}).md`;
    const body = this.initialBody(result.frontmatter, metadata);
    const file = await this.app.vault.create(normalizePath(path), `---\n${stringifyYaml(result.frontmatter)}---\n\n${body}`);
    this.pending.set(file, { saved: result.frontmatter });
    return { file, created: true, adopted: result.adopted, preserved: result.preserved, warnings };
  }

  private initialBody(frontmatter: Record<string, unknown>, metadata?: SourceMetadata, coverLink?: string): string {
    const lines = [`# ${markdownText(String(frontmatter.title))}`, ''];
    const cover = frontmatter.cover;
    if (typeof cover === 'string') {
      lines.push(coverLink ?? (/^https?:\/\//i.test(cover) ? `![封面](<${cover.replace(/>/g, '%3E')}>)` : `![[${cover}]]`), '');
    }
    if (frontmatter.summary) lines.push(markdownText(String(frontmatter.summary)), '');
    if (metadata) lines.push(`[作品详情 · ${providerName(metadata.provider)}](${metadata.url})`, '');
    lines.push('<!-- 正文由你维护；刷新仅更新属性中的来源信息和未被人工修改的采用值。 -->', '');
    return lines.join('\n');
  }
}
