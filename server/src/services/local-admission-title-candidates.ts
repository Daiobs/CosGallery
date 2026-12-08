import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { parseWorkTitle } from '../utils/work-title.js';

export type AdmissionMatchEvidence = { level: 'exact' | 'similar' | 'path'; reasons: string[] };
export type AdmissionPeerMatchKind = 'exact' | 'candidate' | 'version' | 'weak' | 'series';
export type AdmissionPeerCandidate = { sourceRelativePath: string; matchKind?: AdmissionPeerMatchKind; reasons: string[] };

/**
 * Computes deterministic connected-component cluster IDs across peer candidate relations.
 * Only groups with >= 2 items receive a clusterId. Purely an aid for UI side-by-side review.
 */
export function assignPeerClusterIds(
  peerMap: ReadonlyMap<string, { items: readonly Pick<AdmissionPeerCandidate, 'sourceRelativePath'>[]; truncated: boolean }>
): Map<string, string> {
  const adj = new Map<string, Set<string>>();
  for (const [source, { items }] of peerMap) {
    if (items.length === 0) continue;
    let set = adj.get(source);
    if (!set) {
      set = new Set<string>();
      adj.set(source, set);
    }
    for (const peer of items) {
      set.add(peer.sourceRelativePath);
      let rev = adj.get(peer.sourceRelativePath);
      if (!rev) {
        rev = new Set<string>();
        adj.set(peer.sourceRelativePath, rev);
      }
      rev.add(source);
    }
  }
  const visited = new Set<string>();
  const clusterByPath = new Map<string, string>();
  const nodes = [...adj.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const start of nodes) {
    if (visited.has(start)) continue;
    const component: string[] = [];
    const queue = [start];
    visited.add(start);
    while (queue.length > 0) {
      const current = queue.shift()!;
      component.push(current);
      for (const next of adj.get(current) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    if (component.length < 2) continue;
    component.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const clusterId = fingerprint(component).slice(0, 12);
    for (const member of component) {
      clusterByPath.set(member, clusterId);
    }
  }
  return clusterByPath;
}
type IndexedTitle = { workId: number; kind: 'title' | 'directory'; volumeSignature?: string };
const volumeSignature=(title:string)=>[...title.normalize('NFKC').matchAll(/\bvol\.?\s*(\d+)/giu)].map(match=>String(Number(match[1]))).join(',');
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

// ONLY a manual-review recall key. Version suffix differences never establish
// Work identity. VOL suffix removal is confined to this lossy recall key;
// the original version/number and exact parser output remain untouched.
function reviewTitle(title:string,names:readonly string[]) {
  // Shared exact parsing intentionally preserves more information. Extra
  // presentation cleanup here is ONLY for explicit manual review suggestions.
  let normalized=title.normalize('NFKC').replace(/\s*\[(?=[^\]]*\d)(?:\d+(?:\.\d+)?\s*(?:P|V|KB|MB|GB|TB|K|M|G|T|B)[\s+\-/]*)+\]\s*$/iu,'').trim();
  const patterns=names.filter(Boolean).sort((a,b)=>b.length-a.length).map(name=>{
    const escaped=[...name.normalize('NFKC').replace(/\s+/gu,'')].map(char=>char.replace(/[.*+?^${}()|[\]\\]/gu,'\\$&')).join('\\s*');
    return new RegExp(`^(?:\\(\\s*${escaped}\\s*\\)|\\[\\s*${escaped}\\s*\\]|${escaped}(?=$|[\\s_]))[\\s_]*`,'iu');
  });
  // Prefixes may repeat as canonical name + parenthesized registered alias.
  // Only already registered names are removed; this never learns an alias.
  for(let n=0;n<names.length+1;n++){
    const next=patterns.reduce((value,pattern)=>value.replace(pattern,''),normalized).trim();
    if(next===normalized)break;normalized=next;
  }
  return parseWorkTitle(normalized,names).displayTitle.trim();
}

function versionSuggestionKey(title: string, names: readonly string[]) {
  let stripped=reviewTitle(title,names);
  const color='(?:red|blue|green|black|white|pink|purple|yellow|orange|gray|grey|silver|gold)';
  // Peel suffix wrappers/markers, not arbitrary middle title words/numbers.
  const suffix=new RegExp(`(?:[\\s_.+-]+|\\s*[([]\\s*)(?:\\+?\\s*video|v\\d+|${color}(?:[. _-]*ver\\.?)?(?:[ _-]+sp)?|[\\p{L}\\p{N}]+[. _-]+ver\\.?|vol\\.?\\s*\\d+)\\s*[)\\]]?\\s*$`,'iu');
  for(let n=0;n<4;n++){const next=stripped.replace(suffix,'').trim();if(next===stripped)break;stripped=next;}
  return parseWorkTitle(stripped, names).candidateKey;
}

function studioSeriesKey(title:string,names:readonly string[]) {
  const value=reviewTitle(title,names);
  // Both an explicit studio token AND structured alphabetic series-number
  // are required. A bare NO, equal file counts or byte sizes is never evidence.
  const match=/^(?:\[([\p{L}\p{N} .&_\-]{2,40})\]|([A-Z][A-Z0-9_&]*(?:\s+[A-Z][A-Z0-9_&]*){0,4}))\s+([A-Z]{2,10})[ -]+(\d{2,6})(?=\s|$)/u.exec(value);
  if(!match||['NO','VOL','VER'].includes(match[3]!))return '';
  return `${(match[1]??match[2])!.replace(/\s+/gu,'').toLocaleLowerCase('en-US')}|${match[3]}|${Number(match[4])}`;
}

const WEAK_RECALL_STOPWORDS = new Set(
  [
    '写真',
    '合集',
    '全集',
    '套图',
    '自拍',
    '私房',
    '视频',
    '正片',
    '福利',
    '日常',
    '花絮',
    '原图',
    '精选',
    '无水印',
    '完整版',
    '死库水',
    '水手服',
    '女仆装',
    '兔女郎',
    '小黑裙',
    '小白裙',
    '比基尼',
    '圣诞装',
    '体操服',
    '和服照',
    '制服照',
    '校园风',
    '温泉照',
    '居家服',
    '运动服',
    '蕾丝裙',
    '黑丝照',
    '白丝照',
    '旗袍装',
    '双马尾',
    'jk制服',
    'ol制服',
    '女仆服',
    '兔女郎装',
    '圣诞节',
    '万圣节',
    '情人节',
    '春节照',
    '泳装照',
    '私房照',
    '自拍照',
    '写真集',
    '美少女',
    '白丝袜',
    '黑丝袜',
    '连衣裙',
    '水手裙',
    '旗袍裙',
    '制服诱惑',
    '纯欲风',
    '甜美风',
    '暗黑风',
    'cosplay',
    'photo',
    'photos',
    'video',
    'videos',
    'album',
    'albums',
    'bonus',
    'extra',
    'part',
    'set',
    'collection',
    'special',
    'preview',
    'gallery',
    'picture',
    'pictures',
    'image',
    'images'
  ].map((s) => s.toLocaleLowerCase('en-US'))
);

const MAX_WEAK_BUCKET_FANOUT = 25;

function compactAlphaNumKey(value: string): string {
  return value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLocaleLowerCase('en-US');
}

function semanticWeight(compactKey: string): number {
  let weight = 0;
  for (const ch of compactKey) {
    weight += /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch) ? 2 : 1;
  }
  return weight;
}

function isPureAscii(compactKey: string): boolean {
  return /^[a-z0-9]+$/u.test(compactKey);
}

function isUsefulTailKey(compactKey: string): boolean {
  if (!compactKey || /^\d+$/u.test(compactKey)) return false;
  if (WEAK_RECALL_STOPWORDS.has(compactKey)) return false;
  const weight = semanticWeight(compactKey);
  if (isPureAscii(compactKey)) return weight >= 7;
  return weight >= 6;
}

function isUsefulWeakBaseKey(compactKey: string): boolean {
  if (!compactKey || /^\d+$/u.test(compactKey)) return false;
  if (WEAK_RECALL_STOPWORDS.has(compactKey)) return false;
  return semanticWeight(compactKey) >= 4;
}

/**
 * Strips malformed/variant trailing media stat clusters (e.g. `[80P+1V/1.2GB]]`, `(50P 800MB))`, `【60P+2V】`, `80P 1.2GB]`).
 * Strictly confined to manual-review weak recall; never modifies exactKey or displayTitle.
 */
function stripTrailingStatAnnotations(raw: string): { value: string; stripped: boolean } {
  let value = raw.normalize('NFKC').trim();
  let stripped = false;
  const statUnit = '(?:p|v|张|图|套|视频|kb|mb|gb|tb|k|m|g|t|b)';
  const statBody = `(?=[^\\]()【】]*\\d)(?:\\d+(?:\\.\\d+)?\\s*${statUnit}[\\s+\\-/,，]*)+`;
  const bracketedStat = new RegExp(`\\s*[\\[\\(【]\\s*${statBody}[\\]\\)】]*\\s*$`, 'iu');
  const bareClosedStat = new RegExp(`\\s+${statBody}[\\]\\)】]+\\s*$`, 'iu');
  for (let i = 0; i < 3; i++) {
    const next = value.replace(bracketedStat, '').replace(bareClosedStat, '').trim();
    if (next === value) break;
    value = next;
    stripped = true;
  }
  return { value, stripped };
}

/**
 * Strips leading date / month prefixes (e.g. `2025年03月 `, `[2025.03] `, `2025-03-18 `, `202503 `, `3月 `, `03月刊 `)
 * ONLY when followed by a meaningful remaining title.
 */
function stripLeadingDatePrefix(raw: string): { value: string; stripped: boolean } {
  const value = raw.trim();
  const patterns = [
    /^[\[【(]\s*(?:20\d{2}|19\d{2})(?:[.\-/年]\s*\d{1,2}(?:[.\-/月]\s*\d{1,2}日?)?月?)?\s*[\]】)]\s*(?:[-:：._]\s*)?/u,
    /^[\[【(]\s*\d{1,2}月刊?\s*[\]】)]\s*(?:[-:：._]\s*)?/u,
    /^(?:20\d{2}|19\d{2})年\s*\d{1,2}月(?:\s*\d{1,2}日)?\s*(?:[-:：._]\s*|\s+)/u,
    /^(?:20\d{2}|19\d{2})[.\-/]\d{1,2}(?:[.\-/]\d{1,2})?\s*(?:[-:：._]\s*|\s+)/u,
    /^(?:20\d{2})(?:0[1-9]|1[0-2])(?:[0-3]\d)?\s*(?:[-:：._]\s*|\s+)/u,
    /^(?:0?[1-9]|1[0-2])月刊?\s*(?:[-:：._]\s*|\s+)/u
  ];
  for (const pattern of patterns) {
    const next = value.replace(pattern, '').trim();
    if (next !== value && isUsefulWeakBaseKey(compactAlphaNumKey(next))) {
      return { value: next, stripped: true };
    }
  }
  return { value, stripped: false };
}

/**
 * Peels conservative trailing split / collection / edition markers (e.g. `Part 1`, `A`, `B`, `A+B`, `(上)`, `合集`, `无水印`, `完整版`).
 */
function stripTrailingSplitAndPackMarkers(raw: string): { value: string; stripped: boolean } {
  let value = raw.trim();
  let stripped = false;
  const color = '(?:red|blue|green|black|white|pink|purple|yellow|orange|gray|grey|silver|gold)';
  const patterns = [
    /(?:\s*[(（\[【]\s*(?:part\s*[a-z0-9]+|pt\.?\s*[a-z0-9]+|[a-d]\s*[+&/]\s*[a-d]|[a-d]|上|中|下|前篇|后篇|上集|下集|合集|全集|完整版|精选|无水印|原图|压缩版|未删减|补档|sp)\s*[)）\]】]\s*)$/iu,
    /(?:[\s_.\-+]+(?:part\s*[a-z0-9]+|pt\.?\s*[a-z0-9]+|合集|全集|完整版|精选|无水印|原图|压缩版|未删减|补档|上集|下集|前篇|后篇|[a-d]\s*[+&/]\s*[a-d]))\s*$/iu,
    /(?:[\s_\-+]+(?:[ab]|上|下))\s*$/iu,
    new RegExp(
      `(?:[\\s_.+-]+|\\s*[(（\\[]\\s*)(?:\\+?\\s*video|v\\d+|${color}(?:[. _-]*ver\\.?)?(?:[ _-]+sp)?|[\\p{L}\\p{N}]+[. _-]+ver\\.?|vol\\.?\\s*\\d+)\\s*[)）\\]]?\\s*$`,
      'iu'
    )
  ];
  for (let i = 0; i < 4; i++) {
    let changed = false;
    for (const pattern of patterns) {
      const next = value.replace(pattern, '').trim();
      if (next !== value && isUsefulWeakBaseKey(compactAlphaNumKey(next))) {
        value = next;
        stripped = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { value, stripped };
}

interface WeakTitleSignals {
  weakBaseKey: string;
  tailKeys: string[];
  strippedStat: boolean;
  strippedDate: boolean;
  strippedSplit: boolean;
}

function stripLeadingReleaseNoiseTag(raw: string): { value: string; stripped: boolean } {
  const value = raw.trim();
  const pattern =
    /^[\[【(（]\s*(?:自购|赞助|会员|新作|补档|原图|无水印|高清|精选|推荐|合集|完整版|未删减|福利|vip|hd)\s*[\]】)）]\s*(?:[-:：._/|｜]\s*)?/iu;
  const next = value.replace(pattern, '').trim();
  if (next !== value && isUsefulWeakBaseKey(compactAlphaNumKey(next))) {
    return { value: next, stripped: true };
  }
  return { value, stripped: false };
}

function extractWeakTitleSignals(title: string, names: readonly string[]): WeakTitleSignals {
  // 1. Clean malformed/variant trailing stats first so reviewTitle can parse cleanly
  const statCleaned = stripTrailingStatAnnotations(title);
  let core = reviewTitle(statCleaned.value, names);
  // 2. Also strip a second pass of stats in case a creator/alias suffix sat after the stat block
  const statCleaned2 = stripTrailingStatAnnotations(core);
  core = statCleaned2.value;
  // 3. Iteratively peel leading release-noise tags, numeric/NO prefixes, and date/month prefixes in any order
  let strippedDate = false;
  for (let i = 0; i < 3; i++) {
    const before = core;
    const tagCleaned = stripLeadingReleaseNoiseTag(core);
    core = tagCleaned.value;
    const numStripped = core.replace(/^(?:(?:no\.?|vol\.?)\s*\d+|\d{1,5})\s*(?:[-:：.、]\s*|\s+)/iu, '').trim();
    if (numStripped !== core && isUsefulWeakBaseKey(compactAlphaNumKey(numStripped))) {
      core = numStripped;
    }
    const dateCleaned = stripLeadingDatePrefix(core);
    core = dateCleaned.value;
    if (dateCleaned.stripped) strippedDate = true;
    if (core === before) break;
  }
  // 4. Peel trailing split / pack / collection / edition suffixes
  const splitCleaned = stripTrailingSplitAndPackMarkers(core);
  core = splitCleaned.value;

  const weakBaseKey = compactAlphaNumKey(core);
  const validWeakBase = isUsefulWeakBaseKey(weakBaseKey) ? weakBaseKey : '';

  const tailSet = new Set<string>();
  const tryAddTail = (candidate: string) => {
    const tailSplit = stripTrailingSplitAndPackMarkers(candidate.trim()).value;
    const key = compactAlphaNumKey(tailSplit);
    if (key && key !== validWeakBase && isUsefulTailKey(key)) {
      tailSet.add(key);
    }
  };

  // IP / franchise prefix pattern A: leading bracketed tag `[原神] 雷电将军`, `【碧蓝航线】大凤旗袍`, `《IP》角色`
  const bracketPrefix = /^[\[【(（《<]\s*[^\]】)）》>]{1,30}\s*[\]】)）》>]\s*(?:[-:：/|｜]\s*)?(.+)$/u.exec(core);
  if (bracketPrefix?.[1]) {
    tryAddTail(bracketPrefix[1]);
  }
  // IP / franchise prefix pattern B: explicit delimiter `碧蓝航线 - 大凤旗袍`, `原神：雷电将军`, `FGO / 玛修礼服`, `原神 雷电将军`
  const delimPrefix = /^[^\s\-:：/|｜]{2,30}\s*(?:[-—–:：/|｜]+|\s+)\s*(.+)$/u.exec(core);
  if (delimPrefix?.[1]) {
    tryAddTail(delimPrefix[1]);
  }

  return {
    weakBaseKey: validWeakBase,
    tailKeys: [...tailSet],
    strippedStat: statCleaned.stripped || statCleaned2.stripped,
    strippedDate,
    strippedSplit: splitCleaned.stripped
  };
}

/** One creator-scoped load per preview; no source requirement or per-directory library query. */
export class LocalAdmissionTitleCandidates {
  private readonly names: string[];
  private readonly exact = new Map<string, IndexedTitle[]>();
  private readonly similar = new Map<string, IndexedTitle[]>();
  private readonly versions = new Map<string, IndexedTitle[]>();
  private readonly weakBase = new Map<string, IndexedTitle[]>();
  private readonly weakTails = new Map<string, IndexedTitle[]>();
  readonly workIds: ReadonlySet<number>;
  private readonly initialFingerprint: string;

  constructor(private readonly db: DatabaseSync, private readonly creatorId: number) {
    const facts=this.readFacts();this.initialFingerprint=fingerprint(facts);
    this.names=facts.names.map(row=>String(row.name));
    this.workIds = new Set(facts.works.map(row => Number(row.id)));
    for (const row of facts.works) this.index(String(row.display_title), { workId: Number(row.id), kind: 'title' });
    for (const row of facts.directories) {
      this.index(String(row.folder_name), { workId: Number(row.work_id), kind: 'directory' });
    }
  }

  private readFacts() {
    // A short read snapshot; never hold it over asynchronous disk inventory.
    this.db.exec('SAVEPOINT admission_title_facts');
    try{return {
      names:this.db.prepare(`SELECT 'canonical' AS kind,id AS recordId,canonical_name AS name,is_active FROM archive_catalog_creators WHERE id=?
        UNION ALL SELECT 'alias',rowid,alias,1 FROM archive_catalog_creator_aliases WHERE creator_id=? ORDER BY kind,recordId,name COLLATE BINARY`).all(this.creatorId,this.creatorId),
      works:this.db.prepare('SELECT id,display_title FROM archive_catalog_works WHERE creator_id=? ORDER BY id').all(this.creatorId),
      directories:this.db.prepare(`SELECT l.id,l.work_id,l.folder_name FROM archive_catalog_local_works l
        JOIN archive_catalog_works w ON w.id=l.work_id WHERE w.creator_id=? ORDER BY l.id`).all(this.creatorId),
    };}finally{this.db.exec('RELEASE admission_title_facts');}
  }

  /** Called once under the draft-save transaction, after all asynchronous work. */
  unchanged() { return this.initialFingerprint===fingerprint(this.readFacts()); }

  private index(title: string, entry: IndexedTitle) {
    entry={...entry,volumeSignature:volumeSignature(title)};
    const parsed = parseWorkTitle(title, this.names);
    const weak = extractWeakTitleSignals(title, this.names);
    for (const [map, key] of [[this.exact, parsed.exactKey], [this.similar, parsed.candidateKey],
      [this.versions, versionSuggestionKey(title, this.names)], [this.weakBase, weak.weakBaseKey]] as const) {
      if (key) map.set(key, [...(map.get(key) ?? []), entry]);
    }
    for (const tailKey of weak.tailKeys) {
      this.weakTails.set(tailKey, [...(this.weakTails.get(tailKey) ?? []), entry]);
    }
  }

  find(title: string): Map<number, AdmissionMatchEvidence> {
    const parsed = parseWorkTitle(title, this.names);
    const weak = extractWeakTitleSignals(title, this.names);
    const matches = new Map<number, AdmissionMatchEvidence>();
    const add = (entries: IndexedTitle[] | undefined, level: AdmissionMatchEvidence['level'], reason: string, maxFanout?: number) => {
      if (!entries?.length) return;
      if (maxFanout !== undefined) {
        const distinctWorks = new Set(entries.map((e) => e.workId));
        if (distinctWorks.size > maxFanout) return;
      }
      for (const entry of entries) {
        const previous = matches.get(entry.workId);
        if(previous&&level==='similar')continue;
        const versionMismatch=level==='exact'&&entry.volumeSignature!==volumeSignature(title);
        const actualLevel=versionMismatch?'similar':level;
        const description = `${entry.kind === 'directory' ? '已有本地目录名' : '已有作品标题'}${versionMismatch?'存在VOL版本差异；仅供人工核对':reason}`;
        const reasons = [...new Set([...(previous?.reasons ?? []), description])];
        matches.set(entry.workId, { level: previous?.level === 'exact' ? 'exact' : actualLevel, reasons });
      }
    };
    add(this.exact.get(parsed.exactKey), 'exact', '规范化后相同；仍需人工确认作品身份');
    add(this.similar.get(parsed.candidateKey), 'similar', '忽略大小写、间距或标点后相似；不是身份依据');
    add(this.versions.get(versionSuggestionKey(title, this.names)), 'similar', '标题主体相似，可能存在版本或视频内容差异；仅供人工核对');
    if (weak.weakBaseKey) {
      const weakReason = weak.strippedDate
        ? '去除日期/月份前缀后标题相近；仅供人工核对'
        : weak.strippedSplit
          ? '去除拆包/分卷/合集或版本尾标后标题主体相近；仅供人工核对'
          : '去除畸形统计括号或外站修饰后标题主体相近；仅供人工核对';
      add(this.weakBase.get(weak.weakBaseKey), 'similar', weakReason, MAX_WEAK_BUCKET_FANOUT);
      add(
        this.weakTails.get(weak.weakBaseKey),
        'similar',
        '疑似与带作品/主题前缀的已有作品主体一致；仅供人工核对',
        MAX_WEAK_BUCKET_FANOUT
      );
    }
    for (const tailKey of weak.tailKeys) {
      // Asymmetric prefix recall only (`[IP] Character` <-> `Character`); avoid symmetric tail<->tail
      // joins across two items with different explicit IP prefixes (e.g. `[IP-A] 圣诞礼服` vs `[IP-B] 圣诞礼服`).
      add(
        this.weakBase.get(tailKey),
        'similar',
        '去除前置作品/主题标签后与已有作品主体相近；仅供人工核对',
        MAX_WEAK_BUCKET_FANOUT
      );
    }
    return matches;
  }

  sourceEvidence(title: string, sourceTitle: string): AdmissionMatchEvidence {
    const incoming=parseWorkTitle(title,this.names),source=parseWorkTitle(sourceTitle,this.names);
    const exact=!!incoming.exactKey&&incoming.exactKey===source.exactKey&&volumeSignature(title)===volumeSignature(sourceTitle);
    return {level:exact?'exact':'similar',
      reasons:[exact?'已有来源标题规范化后相同；仍需人工确认作品身份':'已有来源标题相关，可能存在版本差异；来源编号不作为作品身份']};
  }

  /** Selected siblings only: indexed joins, capped output, no pairwise n² scan. */
  peers(paths:readonly string[]):Map<string,{items:AdmissionPeerCandidate[];truncated:boolean}> {
    const rows=[...new Set(paths)].sort().map(sourceRelativePath=>{
      const parsed=parseWorkTitle(sourceRelativePath,this.names),volume=volumeSignature(sourceRelativePath);
      const series=studioSeriesKey(sourceRelativePath,this.names);
      const weak=extractWeakTitleSignals(sourceRelativePath,this.names);
      const numberedOnly=/^(?:(?:NO\.?|VOL\.?)\s*)?\d+$/iu.test(reviewTitle(sourceRelativePath,this.names));
      const keys: Array<{ kind: AdmissionPeerMatchKind; key: string; reason: string }> = ([
        ['exact', parsed.exactKey, '本批目录标题规范化后相同；是否同一作品仍需人工确认'],
        ['candidate', parsed.candidateKey, '本批目录标题忽略大小写、间距或标点后相似；仅供核对'],
        ['version', versionSuggestionKey(sourceRelativePath, this.names), '本批目录标题主体相似，可能有颜色、版本或视频内容差异；仅供核对'],
        ['weak', weak.weakBaseKey, '本批目录去除日期、畸形尾标或拆包/合集标记后标题主体相近；仅供核对'],
        ['series', series, '本批目录具有相同明确厂牌及系列编号；标题可能不同，不能仅凭编号认同作品']
      ] as Array<[AdmissionPeerMatchKind, string | null | undefined, string]>)
        .filter(([, key]) => !!key && !numberedOnly)
        .map(([kind, key, reason]) => ({ kind, key: JSON.stringify([kind, key, volume]), reason }));
      return { sourceRelativePath, keys };
    });
    const buckets=new Map<string,string[]>();
    for(const row of rows)for(const {key} of row.keys){const entries=buckets.get(key)??[];entries.push(row.sourceRelativePath);buckets.set(key,entries);}
    const result=new Map<string,{items:AdmissionPeerCandidate[];truncated:boolean}>();
    for(const row of rows){
      const matches=new Map<string,AdmissionPeerCandidate>();let truncated=false;
      for(const {kind,key,reason} of row.keys){const bucket=buckets.get(key)!;
        if(bucket.length>51)truncated=true;
        // The extra slot covers self exclusion. Multiple keys add at most 4×51
        // candidates, independent of dense bucket size.
        for(const peer of bucket.slice(0,52))if(peer!==row.sourceRelativePath&&!matches.has(peer))matches.set(peer,{sourceRelativePath:peer,matchKind:kind,reasons:[reason]});
      }
      const items=[...matches.values()].sort((a,b)=>a.sourceRelativePath<b.sourceRelativePath?-1:a.sourceRelativePath>b.sourceRelativePath?1:0);
      result.set(row.sourceRelativePath,{items:items.slice(0,50),truncated:truncated||items.length>50});
    }
    return result;
  }
}
