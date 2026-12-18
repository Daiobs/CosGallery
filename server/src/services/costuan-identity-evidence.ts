import { z } from 'zod';
import { RequestInputError } from '../utils/request-input-error.js';

export const costuanIdentityEvidenceSchema = z.object({
  version: z.literal(1),
  pageUrl: z.string().max(2000),
  creatorTags: z.array(z.object({ name: z.string().trim().min(1).max(255), url: z.string().max(2000) }).strict()).max(20)
}).strict();

function costuanUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['costuan.com', 'www.costuan.com'].includes(url.hostname)
      && !url.username && !url.password && !url.port && !url.search && !url.hash ? url : null;
  } catch { return null; }
}

export function checkedIdentityEvidence(input: unknown, postId: string) {
  const parsed = costuanIdentityEvidenceSchema.safeParse(input);
  if (!parsed.success || costuanUrl(parsed.data.pageUrl)?.pathname !== `/${postId}.html`
    || parsed.data.creatorTags.some(tag => !/^\/tag\/\d+$/.test(costuanUrl(tag.url)?.pathname ?? ''))) {
    throw new RequestInputError('身份页面证据无效：文章地址或本篇标签链接与指定 Costuan 合集不符；保留暂停，需人工检查。', 'COSTUAN_IDENTITY_INVALID');
  }
  return parsed.data;
}
