import { extractMediaTailBracket, type ParsedMediaTail } from './ecytt-parser.js';

/**
 * Built-in zero-dependency Traditional Chinese & Japanese Shinjitai -> Simplified Chinese folding map.
 * Strictly scoped to upstream radar loose recall (never touches authoritative work-title.ts or DB titles).
 */
const CJK_FOLD_PAIRS =
  '樂乐楽乐絶绝絕绝櫻樱桜樱綻绽愛爱夢梦戀恋變变変变實实実实廣广広广應应応应氣气気气對对対对傳传伝传轉转転转賣卖売卖讀读読读續续続续繪绘絵绘總总総总經经経经結结繊纤纖纤縱纵縦纵綠绿緑绿緣缘縁缘黒黑黙默點点國国團团圖图園园圓圆円圆驛驿駅驿姫姬凜凛螢萤蛍萤貓猫兎兔龍龙竜龙劍剑剣剑曉晓暁晓澤泽沢泽瀧泷滝泷濱浜邊边辺边澀涩渋涩淺浅滿满満满濟济済济淨净浄净淚泪溫温湯汤燒烧焼烧煙烟燈灯獸兽獣兽獨独狹狭獻献現现發发発发髮发髪发顏颜顔颜賴赖頼赖類类顯显顕显飛飞飾饰館馆驅驱駆驱騷骚騒骚驗验験验鳴鸣雞鸡鶏鸡鶴鹤麗丽麥麦麵面麺面黃黄齒齿歯齿齡龄齢龄眞真穩稳窓窗競竞筆笔築筑簡简紅红純纯紙纸級级紛纷細细終终組组絆绊絡络給给統统絹绢維维網网綿绵緊紧緒绪線线締缔編编練练縛缚縫缝縮缩織织繩绳縄绳聽听聴听聖圣聲声職职臉脸艦舰艷艳艶艳華华萬万葉叶蒼苍蓮莲薔蔷藍蓝藥药薬药蘭兰蘿萝虜虏蟲虫衛卫裝装裏里裡里補补製制複复褲裤襪袜襯衬襲袭見见規规視视覺觉覚觉覽览覧览親亲觀观観观觸触計计討讨訓训記记訪访設设許许譯译訳译訴诉診诊證证証证評评詞词詩诗試试話话誕诞誘诱語语誠诚誤误說说説说課课調调談谈請请論论諸诸諾诺謀谋謎谜謝谢謹谨識识譜谱議议護护讓让讚赞贊赞豐丰豊丰貝贝貞贞負负財财貢贡貧贫貨货販贩貪贪貫贯責责貯贮貴贵買买貸贷費费貼贴貿贸賀贺資资賊贼賓宾賞赏賢贤質质賭赌購购賽赛贈赠趙赵趕赶趨趋躍跃軀躯車车軌轨軍军軒轩軟软較较載载輔辅輕轻軽轻輛辆輝辉輩辈輪轮輯辑輸输轟轰辦办辭辞農农這这連连週周進进遊游運运過过達达違违遠远適适選选遺遗還还邁迈邏逻郵邮鄉乡郷乡醜丑醫医釋释釈释針针釣钓鈴铃鐵铁鉄铁銀银銃铳銅铜銘铭銳锐鋭锐銷销鋪铺鋼钢錄录録录錯错錢钱錦锦錫锡鍋锅鍛锻鍵键鍾钟鎖锁鎮镇鏡镜鐘钟鑑鉴鑽钻長长門门閃闪閉闭開开閑闲間间聞闻關关関关閣阁閥阀閨闺閱阅閲阅闘斗鬥斗闇暗陥陷陰阴陳陈陸陆陽阳隊队階阶際际隱隐隠隐隣邻隨随險险隻只雙双雜杂雑杂雛雏離离難难雲云電电靈灵霊灵靜静韓韩韻韵響响頁页頂顶頃顷項项順顺須须預预頑顽頒颁頓顿領领頭头頰颊頬颊頻频顆颗題题額额願愿顛颠顧顾風风颯飒飄飘飯饭飲饮飽饱餅饼養养餌饵餓饿餘余馬马馴驯馳驰駄驮駐驻駒驹駕驾駝驼駭骇駿骏騎骑騙骗驚惊驟骤體体鬆松魚鱼魯鲁鮮鲜鯉鲤鯨鲸鳥鸟鳩鸠鳳凤鳶鸢鴉鸦鴨鸭鴻鸿鵝鹅鵬鹏鷹鹰黨党齊齐齋斋龜龟個个們们僅仅價价優优儀仪傷伤傾倾偽伪備备儲储兒儿兩两冊册寫写決决凍冻凱凯別别劃划劇剧劉刘劑剂動动務务勝胜勞劳勢势勸劝勵励區区協协單单卻却廠厂廳厅厭厌厲厉參参叢丛員员喚唤喪丧喬乔嗎吗嗚呜圍围場场塊块塗涂報报塵尘墊垫墜坠墮堕壞坏壯壮壺壶壽寿夠够夥伙夾夹奪夺奮奋妝妆媽妈婦妇娛娱嬌娇嬰婴孫孙學学寧宁審审寬宽寵宠寶宝將将專专尋寻導导層层屬属岡冈島岛峽峡嵐岚嶽岳嶺岭幣币師师帳帐帶带幀帧幫帮幹干幾几庫库慶庆廟庙廢废異异張张強强彈弹彎弯歸归當当彥彦從从復复徹彻恆恒恥耻悅悦悶闷惡恶悪恶惱恼慘惨慚惭慣惯憑凭憲宪憶忆懷怀懸悬戲戏戰战戶户執执擴扩掃扫揚扬換换揮挥損损搖摇搶抢擊击擋挡擔担據据擠挤擬拟擾扰擺摆攝摄攤摊攪搅攬揽敗败敘叙數数敵敌斂敛斷断時时晉晋晝昼暈晕暫暂曆历曖暧曠旷曬晒書书會会東东條条來来極极構构槍枪樣样標标樓楼樞枢機机橫横樹树橋桥檢检檔档欄栏權权歡欢歲岁歷历殘残殺杀毀毁畢毕沒没沖冲況况涼凉測测準准溝沟滅灭漁渔漸渐潔洁潛潜潤润濁浊濃浓濕湿濤涛濫滥瀉泻濺溅灣湾災灾為为烏乌無无煩烦熱热燙烫營营燦灿燭烛爛烂爭争爾尔牆墙犢牍牽牵犧牺狀状猶犹獄狱獅狮獲获獵猎瑪玛瑤瑶環环璽玺瓊琼產产畫画疇畴疊叠療疗監监盤盘盧卢眾众睜睁瞞瞒矚瞩矯矫礦矿碼码磚砖礎础礙碍禮礼禱祷稱称種种積积窮穷窺窥竅窍簽签簾帘籃篮籌筹籠笼籤签納纳紋纹絲丝綁绑綜综綱纲緞缎繞绕繼继纜缆羅罗罰罚罵骂罷罢羈羁義义習习翹翘聯联聰聪脫脱脹胀腳脚腦脑腫肿腸肠膠胶膩腻臘腊臟脏與与興兴舉举舊旧艙舱藝艺節节範范榮荣蓋盖蘇苏處处虛虚號号虧亏衝冲訂订訊讯註注詠咏該该詳详誇夸誌志認认誰谁諦谛諺谚謂谓譽誉賦赋賺赚並并亂乱亞亚億亿倉仓倫伦俠侠偵侦側侧僑侨傑杰傢家傭佣兌兑茲兹內内馮冯刪删則则剛刚剝剥創创勁劲勳勋勻匀匯汇匱匮壓压廁厕廂厢廈厦廚厨廄厩縣县嘆叹嘰叽嚇吓呂吕啟启吳吴吶呐囈呓嘔呕唄呗啞哑噴喷嗆呛囑嘱嚴严嘗尝嘩哗嘯啸嚕噜囂嚣堅坚壇坛壩坝塢坞墳坟墾垦壘垒壙圹壟垄僕仆後后臺台檯台颱台麼么漢汉苺莓姉姐蘋苹菓果鏈链鑰钥紗纱綢绸繡绣襖袄鬚须頸颈鎧铠斬斩嫵妩癡痴擁拥撫抚獎奖緩缓蔔卜';

const CJK_FOLD_MAP: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  const chars = [...CJK_FOLD_PAIRS];
  for (let i = 0; i + 1 < chars.length; i += 2) {
    const src = chars[i]!;
    const dst = chars[i + 1]!;
    if (src !== dst && !map.has(src)) {
      map.set(src, dst);
    }
  }
  return map;
})();

/**
 * Structural / platform / studio stopwords that cannot serve alone as a Tier 3 exact core key.
 */
const STRUCTURAL_CORE_STOPWORDS = new Set([
  'cos',
  'cosplay',
  'photo',
  'photos',
  'gallery',
  'collection',
  'set',
  'vol',
  'part',
  'ver',
  'video',
  'movie',
  'bonus',
  'special',
  'extra',
  'selfie',
  'fantia',
  'patreon',
  'gumroad',
  'onlyfans',
  'candfans',
  'herovia',
  'xiuren',
  'youwu',
  'mfstar',
  'imiss',
  'mygirl',
  'bololi',
  'ugirls',
  'feilin',
  'miitao',
  'tuigirl',
  '合集',
  '订阅',
  '月度',
  '月度订阅',
  '舰长',
  '作品',
  '写真',
  '套图',
  '图集',
  '私房',
  '自拍',
  '福利',
  '特典',
  '视频',
  '花絮',
  '未公开',
  '无圣光',
  '纯享',
  '纯享版',
  '完整版',
  '高清',
  '高清版'
]);

/**
 * Broader generic theme / costume / IP stopwords blocked specifically from Tier 4 substring containment
 * (so generic outfit tags like "女仆" or studio/IP prefixes alone never trigger substring containment).
 */
const TIER4_CONTAINMENT_STOPWORDS = new Set([
  ...STRUCTURAL_CORE_STOPWORDS,
  '女仆',
  '女仆装',
  '泳装',
  '泳衣',
  '比基尼',
  '死库水',
  '旗袍',
  '和服',
  '浴衣',
  '汉服',
  '古风',
  '婚纱',
  '新娘',
  '睡衣',
  '内衣',
  '情趣',
  '黑丝',
  '白丝',
  '肉丝',
  '丝袜',
  'jk',
  'jk制服',
  'ol',
  '制服',
  '水手服',
  '猫耳',
  '兔女郎',
  '修女',
  '恶魔',
  '小恶魔',
  '天使',
  '学妹',
  '人妻',
  '校园',
  '温泉',
  '海边',
  '夏日',
  '冬季',
  '圣诞',
  '圣诞节',
  '万圣',
  '万圣节',
  '春节',
  '新年',
  '情人节',
  '七夕',
  '性感',
  '清纯',
  '原神',
  '碧蓝航线',
  '明日方舟',
  '崩坏',
  '绝区零',
  '星穹铁道',
  '蔚蓝档案',
  '胜利女神',
  'nikke',
  'fgo',
  'lol',
  '王者荣耀'
]);

const CN_MONTH_MAP: Record<string, number> = {
  十二: 12,
  十一: 11,
  十: 10,
  九: 9,
  八: 8,
  七: 7,
  六: 6,
  五: 5,
  四: 4,
  三: 3,
  二: 2,
  一: 1
};

const CN_ORDINAL_MAP: Record<string, number> = {
  十: 10,
  九: 9,
  八: 8,
  七: 7,
  六: 6,
  五: 5,
  四: 4,
  三: 3,
  二: 2,
  一: 1
};

function parseMonthToken(token: string): number | null {
  if (token in CN_MONTH_MAP) {
    return CN_MONTH_MAP[token]!;
  }
  const n = Number(token);
  return Number.isInteger(n) && n >= 1 && n <= 12 ? n : null;
}

function parseOrdinalToken(token: string): number | null {
  if (token in CN_ORDINAL_MAP) {
    return CN_ORDINAL_MAP[token]!;
  }
  const n = Number(token);
  return Number.isInteger(n) && n >= 1 && n <= 99 ? n : null;
}

export function foldCjkAndHomophones(text: string): string {
  const nfkc = text.normalize('NFKC');
  let folded: string | null = null;
  for (let i = 0; i < nfkc.length; i += 1) {
    const code = nfkc.charCodeAt(i);
    if (code >= 0x3400) {
      const ch = nfkc[i]!;
      const mapped = CJK_FOLD_MAP.get(ch);
      if (mapped !== undefined) {
        if (folded === null) {
          folded = nfkc.slice(0, i);
        }
        folded += mapped;
        continue;
      }
    }
    if (folded !== null) {
      folded += nfkc[i]!;
    }
  }
  let out = folded ?? nfkc;
  if (out.includes('私访')) out = out.replace(/私访/gu, '私房');
  if (out.includes('诱或')) out = out.replace(/诱或/gu, '诱惑');
  if (out.includes('咝')) {
    out = out
      .replace(/咝袜/gu, '丝袜')
      .replace(/(渔网|连裤|过膝|吊带|长筒|蕾)咝/gu, '$1丝')
      .replace(/([白黑肉灰红粉紫蓝绿透网油亮浅深])咝/gu, '$1丝');
  }
  return out;
}

/**
 * Strips whitespace, Unicode punctuation (\p{P}), AND Unicode symbols (\p{S}, including Emoji, +, ♡)
 * and lowercases for loose matching keys.
 */
export function strippedKeyOf(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
}

function strippedKeyAlreadyNfkc(value: string): string {
  return value.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();
}

const TRAILING_COPY_SUFFIX_RE = /(?<!\d)\s*[~～][1-9]\s*$/u;
const TRAILING_PAREN_MEDIA_RE = /\s*[（(]([^()（）]{2,60})[）)]\s*$/u;

function stripTrailingParenMedia(text: string): { strippedText: string; media: ParsedMediaTail | null } {
  const m = TRAILING_PAREN_MEDIA_RE.exec(text);
  if (!m) return { strippedText: text.trim(), media: null };
  const inner = m[1]!.normalize('NFKC').trim();
  // Delegate to extractMediaTailBracket via synthetic closed bracket, then require >= 2 media dimensions or explicit bytes+count
  const check = extractMediaTailBracket(`_[${inner}]`);
  if (!check.media) return { strippedText: text.trim(), media: null };
  const dims =
    Number(check.media.declaredImages !== null) +
    Number(check.media.declaredVideos !== null) +
    Number(check.media.declaredBytes !== null);
  if (dims < 2) {
    return { strippedText: text.trim(), media: null };
  }
  return {
    strippedText: text.slice(0, m.index).trim(),
    media: {
      ...check.media,
      rawBracket: m[0].trim()
    }
  };
}

/**
 * Strips duplicate copy suffixes (~1) and residual media tails (closed, unclosed, unbracketed, or multi-dim parenthesized)
 * while recovering declared media counts for legacy snapshots whose DB columns were NULL.
 */
export function stripRuntimeTitleNoise(text: string): { text: string; fallbackMedia: ParsedMediaTail | null } {
  const trimmed = text.trim();
  if (!trimmed) return { text: '', fallbackMedia: null };
  // Fast path: skip NFKC + media/copy regexes when title has no brackets/tilde and doesn't end with media/paren char
  const lastCode = trimmed.charCodeAt(trimmed.length - 1);
  const endsWithMediaOrParen =
    lastCode === 0x5d /* ] */ ||
    lastCode === 0x3011 /* 】 */ ||
    lastCode === 0x29 /* ) */ ||
    lastCode === 0xff09 /* ） */ ||
    lastCode === 0x50 /* P */ ||
    lastCode === 0x70 /* p */ ||
    lastCode === 0x56 /* V */ ||
    lastCode === 0x76 /* v */ ||
    lastCode === 0x42 /* B */ ||
    lastCode === 0x62 /* b */ ||
    lastCode === 0x4d /* M */ ||
    lastCode === 0x6d /* m */ ||
    lastCode === 0x47 /* G */ ||
    lastCode === 0x67 /* g */ ||
    (lastCode >= 0x31 && lastCode <= 0x39); /* 1-9 for ~1 or MP4 */
  if (
    !endsWithMediaOrParen &&
    !trimmed.includes('[') &&
    !trimmed.includes('【') &&
    !trimmed.includes('~') &&
    !trimmed.includes('～')
  ) {
    return { text: trimmed.normalize('NFKC'), fallbackMedia: null };
  }

  let current = trimmed.normalize('NFKC');
  let fallbackMedia: ParsedMediaTail | null = null;

  for (let pass = 0; pass < 2; pass += 1) {
    const before = current;
    current = current.replace(TRAILING_COPY_SUFFIX_RE, '').trim();

    const bracketRes = extractMediaTailBracket(current);
    if (bracketRes.media && bracketRes.strippedText.length > 0) {
      if (!fallbackMedia) fallbackMedia = bracketRes.media;
      current = bracketRes.strippedText;
    } else {
      const parenRes = stripTrailingParenMedia(current);
      if (parenRes.media && parenRes.strippedText.length > 0) {
        if (!fallbackMedia) fallbackMedia = parenRes.media;
        current = parenRes.strippedText;
      }
    }

    if (current === before) break;
  }

  return { text: current, fallbackMedia };
}

export interface DateSignature {
  year: number | null;
  month: number | null;
  years: number[];
  months: number[];
}

export interface PartVersionSignature {
  partKey: string | null;
  isNonFirstPart: boolean;
  versionKey: string | null;
  isNonFirstVersion: boolean;
  editionLetter: string | null;
}

export interface NormalizedTitleProfile {
  raw: string;
  fallbackMedia: ParsedMediaTail | null;
  volNumber: number | null;
  date: DateSignature;
  partVersion: PartVersionSignature;
  /** Tier 1 key: noise + CJK folded + creator/dual-alias stripped + date normalized + symbol-stripped */
  tier1Key: string;
  /** Tier 3 keys: quoted cores (『...』/「...」/《...》) and date/bonus-stripped core */
  tier3Cores: string[];
  /** Tier 4 containment core (length >= 3, non-stopword, non-numeric) */
  tier4Core: string;
}

export interface EffectiveMediaCounts {
  images: number | null;
  videos: number | null;
}

export function extractVolNumber(text: string, sourceOrderLabel?: string | null): number | null {
  const nfkc = text.normalize('NFKC');
  const m = /(?<![A-Za-z0-9])VOL\.?\s*0*(\d{1,6})(?!\d)/iu.exec(nfkc);
  if (m) {
    const n = Number(m[1]);
    if (Number.isInteger(n)) return n;
  }
  if (sourceOrderLabel) {
    const lm = /^VOL\.?\s*0*(\d{1,6})$/iu.exec(sourceOrderLabel.normalize('NFKC').trim());
    if (lm) {
      const n = Number(lm[1]);
      if (Number.isInteger(n)) return n;
    }
  }
  return null;
}

const DATE_LIKE_START_RE =
  /^(?:20[1-3]\d(?:[-./年]|(?:0[1-9]|1[0-2])(?:月|\s|[-_./]|[\u3400-\u9FFF]|$))|(?:1[5-9]|2\d|3[0-5])(?:年|(?:\s*(?:十二|十一|[一二三四五六七八九十])\s*月)|(?:0[1-9]|1[0-2])\s*月|[./-](?:0?[1-9]|1[0-2])(?:\s*月|\s|[\u3400-\u9FFF]|$)))/u;

const EMBEDDED_NO_RE =
  /(?<![A-Za-z0-9])NO\.?\s*\d{1,6}(?!\d)(?:[\s\-_–—:：.、/|]+|(?=[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF【\[（(《「『]))(.+)$/iu;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface PreparedCreatorMatcher {
  foldedNames: string[];
  lowerFoldedNames: string[];
  hasCjkByIndex: boolean[];
  compactNames: Set<string>;
  trailingCreatorRe: RegExp | null;
}

export function createCreatorNameMatcher(creatorNames: readonly string[]): PreparedCreatorMatcher {
  const foldedSet = new Set<string>();
  const compactNames = new Set<string>();
  for (const raw of creatorNames) {
    const folded = foldCjkAndHomophones(raw).replace(/\s+/gu, ' ').trim();
    if (!folded) continue;
    foldedSet.add(folded);
    const compact = strippedKeyOf(folded);
    if (compact.length >= 2) {
      compactNames.add(compact);
    }
  }
  const foldedNames = [...foldedSet].sort((a, b) => b.length - a.length);
  const lowerFoldedNames = foldedNames.map((n) => n.toLowerCase());
  const hasCjkByIndex = foldedNames.map((n) => /[\u3400-\u9FFF]/u.test(n));
  const trailingCreatorRe =
    foldedNames.length > 0
      ? new RegExp(
          `(?:[\\s\\-–—_:|：/]+(?:by\\s+)?)(?:${foldedNames.map((n) => escapeRegExp(n)).join('|')})\\s*$`,
          'iu'
        )
      : null;
  return { foldedNames, lowerFoldedNames, hasCjkByIndex, compactNames, trailingCreatorRe };
}

function isKnownCreatorToken(text: string, matcher: PreparedCreatorMatcher): boolean {
  const parts = text
    .split(/[/、,|]+/u)
    .map((p) => strippedKeyOf(p))
    .filter(Boolean);
  return parts.some((p) => matcher.compactNames.has(p));
}

function stripCreatorAndOrderTokens(folded: string, matcher: PreparedCreatorMatcher): string {
  let current = folded.replace(/\s+/gu, ' ').trim();

  for (let round = 0; round < 3; round += 1) {
    const before = current;

    // 1. Strip leading NO.<n> (never VOL.<n>, which is an identity anchor)
    const noLead = /^NO\.?\s*\d{1,6}(?!\d)(?:[\s\-_–—:：.、/|]+|(?=[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF【\[（(《「『]))(.+)$/iu.exec(
      current
    );
    if (noLead && noLead[1]!.trim().length > 0) {
      current = noLead[1]!.trim();
    }

    // 2. Strip leading bare numeric order ONLY when it is NOT a date prefix
    if (!DATE_LIKE_START_RE.test(current)) {
      const bareLead = /^\d{1,5}[\s._、：:]+(.+)$/u.exec(current);
      if (bareLead && bareLead[1]!.trim().length >= 2 && !/^[-~～—–]\s*\d+/.test(bareLead[1]!.trim())) {
        current = bareLead[1]!.trim();
      }
    }

    // 3. Strip leading known creator name + optional immediate parenthesized dual alias:
    //    e.g. "别名A(主名B) 2403月作品 主题D" or "主名B 主题D"
    if (matcher.foldedNames.length > 0) {
      const lowerCurrent = current.toLowerCase();
      for (let ni = 0; ni < matcher.foldedNames.length; ni += 1) {
        const name = matcher.foldedNames[ni]!;
        const lowerName = matcher.lowerFoldedNames[ni]!;
        if (!lowerCurrent.startsWith(lowerName)) continue;
        const rest = current.slice(name.length);
        // 3a. Followed immediately by parenthesized dual alias: Name(Alias) ...
        if (rest.includes('(') || rest.includes('（')) {
          const dualParen = /^\s*[（(][^()（）]{1,50}[）)][\s\-–—_:|：/.]*(.*)$/u.exec(rest);
          if (dualParen && dualParen[1]!.trim().length > 0) {
            current = dualParen[1]!.trim();
            break;
          }
        }
        // 3b. Followed by explicit separator
        const sepRest = /^[\s\-–—_:|：/.]+(.*)$/u.exec(rest);
        if (sepRest && sepRest[1]!.trim().length > 0) {
          current = sepRest[1]!.trim();
          break;
        }
        // 3c. CJK creator name immediately followed by date, NO., VOL., or bracketed title
        if (
          matcher.hasCjkByIndex[ni] &&
          rest.trim().length >= 2 &&
          (DATE_LIKE_START_RE.test(rest) || /^(?:NO\.?|VOL\.?|[『「《【\[（(])/iu.test(rest))
        ) {
          current = rest.trim();
          break;
        }
      }
    }

    // 4. Strip leading "UnknownAlias(KnownCreator)" or "(KnownCreator)" (allows spaces inside outer alias)
    if (matcher.compactNames.size > 0 && (current.includes('(') || current.includes('（'))) {
      const leadingParenCreator = /^(?:([^()（）]{1,36}?)\s*)?[（(]([^()（）]{1,50})[）)][\s\-–—_:|：/.]*(.+)$/u.exec(
        current
      );
      if (leadingParenCreator) {
        const outer = leadingParenCreator[1]?.trim() ?? '';
        const inner = leadingParenCreator[2]!.trim();
        const tail = leadingParenCreator[3]!.trim();
        if (
          tail.length >= 2 &&
          isKnownCreatorToken(inner, matcher) &&
          (!outer || (!DATE_LIKE_START_RE.test(outer) && !/^(?:NO\.?|VOL\.?)/iu.test(outer)))
        ) {
          current = tail;
        }
      }
    }

    // 5. Strip embedded "<prefix> NO.<n> <tail>" when prefix is short and not a date
    if (current.includes('NO') || current.includes('no') || current.includes('No') || current.includes('nO')) {
      const embNo = EMBEDDED_NO_RE.exec(current);
      if (embNo && embNo.index > 0 && embNo.index <= 48) {
        const prefix = current.slice(0, embNo.index).trim();
        const tail = embNo[1]!.trim();
        if (prefix.length > 0 && tail.length >= 2 && !DATE_LIKE_START_RE.test(prefix)) {
          current = tail;
        }
      }
    }

    // 6. Strip trailing known creator name (precompiled single RegExp per creator!)
    if (matcher.trailingCreatorRe) {
      const m = matcher.trailingCreatorRe.exec(current);
      if (m && m.index >= 2) {
        const candidate = current.slice(0, m.index).trim();
        if (candidate.length >= 2) {
          current = candidate;
        }
      }
    }

    if (current === before) break;
  }

  return current;
}

function normalizeDatesAndExtract(text: string): { normalizedText: string; date: DateSignature } {
  if (!/[\d月]/u.test(text)) {
    return {
      normalizedText: text,
      date: { year: null, month: null, years: [], months: [] }
    };
  }
  const yearsSet = new Set<number>();
  const monthsSet = new Set<number>();
  let primaryYear: number | null = null;
  let primaryMonth: number | null = null;

  const recordDate = (year: number | null, month: number | null) => {
    if (year !== null) {
      yearsSet.add(year);
      if (primaryYear === null) primaryYear = year;
    }
    if (month !== null) {
      monthsSet.add(month);
      if (primaryMonth === null) primaryMonth = month;
    }
  };

  let out = text;
  const hasMonthChar = out.includes('月');
  const hasYearChar = out.includes('年');
  const has20 = out.includes('20');
  const hasDateSep = out.includes('-') || out.includes('.') || out.includes('/');

  if (hasMonthChar) {
    // 1. 4-digit YYYY年M月 / YYYY年十二月 (+ optional 作品)
    if (hasYearChar && has20) {
      out = out.replace(
        /(?<!\d)(20[1-3]\d)\s*年\s*(0?[1-9]|1[0-2]|十二|十一|[一二三四五六七八九十])\s*月(?:作品)?/gu,
        (_full, yStr: string, mStr: string) => {
          const y = Number(yStr);
          const m = parseMonthToken(mStr);
          if (m === null) return _full;
          recordDate(y, m);
          return ` ${y}年${m}月 `;
        }
      );
    }

    // 2. 2-digit YY年M月 / YY年十二月 (+ optional 作品)
    if (hasYearChar) {
      out = out.replace(
        /(?<!\d)(1[5-9]|2\d|3[0-5])\s*年\s*(0?[1-9]|1[0-2]|十二|十一|[一二三四五六七八九十])\s*月(?:作品)?/gu,
        (_full, yyStr: string, mStr: string) => {
          const y = 2000 + Number(yyStr);
          const m = parseMonthToken(mStr);
          if (m === null) return _full;
          recordDate(y, m);
          return ` ${y}年${m}月 `;
        }
      );
    }

    // 3. 2-digit YY + direct Chinese month + 月 (e.g. "23十二月作品 主题C")
    out = out.replace(
      /(?<!\d)(1[5-9]|2\d|3[0-5])\s*(十二|十一|[一二三四五六七八九十])\s*月(?:作品)?/gu,
      (_full, yyStr: string, mStr: string) => {
        const y = 2000 + Number(yyStr);
        const m = parseMonthToken(mStr);
        if (m === null) return _full;
        recordDate(y, m);
        return ` ${y}年${m}月 `;
      }
    );

    // 5. Compact 4-digit YYMM月 (e.g. "2404月作品 主题B")
    out = out.replace(
      /(?<!\d)(1[5-9]|2\d|3[0-5])(0[1-9]|1[0-2])\s*月(?:作品)?/gu,
      (_full, yyStr: string, mStr: string) => {
        const y = 2000 + Number(yyStr);
        const m = Number(mStr);
        recordDate(y, m);
        return ` ${y}年${m}月 `;
      }
    );

    // 8. 2-digit YY[./-]M月 (e.g. "24.4月作品 主题B", "24-04月")
    if (hasDateSep) {
      out = out.replace(
        /(?<![A-Za-z0-9.])(1[5-9]|2\d|3[0-5])[./-](0?[1-9]|1[0-2])\s*月(?:作品)?/gu,
        (_full, yyStr: string, mStr: string) => {
          const y = 2000 + Number(yyStr);
          const m = Number(mStr);
          recordDate(y, m);
          return ` ${y}年${m}月 `;
        }
      );
    }
  }

  // 4. Compact 6-digit YYYYMM + optional 月/作品 (guard against 8-digit YYYYMMDD)
  if (has20) {
    out = out.replace(
      /(?<!\d)(20[1-3]\d)(0[1-9]|1[0-2])(?:\s*月(?:作品)?|(?=\s|[-_./]|[\u3400-\u9FFF]|$))/gu,
      (_full, yStr: string, mStr: string) => {
        const y = Number(yStr);
        const m = Number(mStr);
        recordDate(y, m);
        return ` ${y}年${m}月 `;
      }
    );
  }

  if (hasDateSep) {
    // 6. Full YYYY[-./]MM[-./]DD: record year/month without erasing day from tier1Key
    if (has20) {
      for (const m of out.matchAll(/(?<!\d)(20[1-3]\d)[-./](0?[1-9]|1[0-2])[-./](0?[1-9]|[12]\d|3[01])(?!\d)/gu)) {
        recordDate(Number(m[1]), Number(m[2]));
      }

      // 7. Full YYYY[-./]MM (not followed by -DD) (+ optional 月/作品)
      out = out.replace(
        /(?<!\d)(20[1-3]\d)[-./](0?[1-9]|1[0-2])(?![-./]\d|\d)(?:\s*月)?(?:作品)?/gu,
        (_full, yStr: string, mStr: string) => {
          const y = Number(yStr);
          const m = Number(mStr);
          recordDate(y, m);
          return ` ${y}年${m}月 `;
        }
      );
    }

    // 9. Bounded 2-digit YY.MM / YY-MM (two-digit month without 月, e.g. "24.04 主题")
    out = out.replace(
      /(?:^|(?<=[\s\-_【\[（(]))(1[5-9]|2\d|3[0-5])[./-](0[1-9]|1[0-2])(?![./-]\d|\d)(?=\s|[\u3400-\u9FFF]|$)/gu,
      (_full, yyStr: string, mStr: string) => {
        const y = 2000 + Number(yyStr);
        const m = Number(mStr);
        recordDate(y, m);
        return ` ${y}年${m}月 `;
      }
    );
  }

  if (hasMonthChar) {
    // 10. Standalone numeric month (e.g. "08月作品", "8月作品", "8月") not preceded by 年 or digit
    out = out.replace(/(?<![\d年])(0?[1-9]|1[0-2])\s*月(?:作品)?/gu, (_full, mStr: string) => {
      const m = Number(mStr);
      recordDate(null, m);
      return ` ${m}月 `;
    });

    // 11. Standalone Chinese month (e.g. "八月作品", "十二月") not preceded by 年 or CJK char (avoids character names like "中野五月")
    out = out.replace(/(?<![\u3400-\u9FFF\d年])(十二|十一|[一二三四五六七八九十])\s*月(?:作品)?/gu, (_full, mStr: string) => {
      const m = parseMonthToken(mStr);
      if (m === null) return _full;
      recordDate(null, m);
      return ` ${m}月 `;
    });
  }

  // 12. Standalone 4-digit year (e.g. "2024年圣诞" or "2024 圣诞")
  if (has20) {
    for (const m of out.matchAll(/(?<![A-Za-z0-9])(20[1-3]\d)(?:\s*年)?(?![A-Za-z0-9])/gu)) {
      recordDate(Number(m[1]), null);
    }
  }

  return {
    normalizedText: out.replace(/\s+/gu, ' ').trim(),
    date: {
      year: primaryYear,
      month: primaryMonth,
      years: [...yearsSet],
      months: [...monthsSet]
    }
  };
}

export function extractPartVersionSignature(foldedText: string): PartVersionSignature {
  let partKey: string | null = null;
  let isNonFirstPart = false;
  let versionKey: string | null = null;
  let isNonFirstVersion = false;
  let editionLetter: string | null = null;

  // Part markers: 上/中/下/前/后
  if (/(?:上篇|上集|上部|上卷|[（(]\s*上\s*[)）]|\s+上$)/u.test(foldedText)) {
    partKey = 'half:upper';
    isNonFirstPart = false;
  } else if (/(?:中篇|中集|中部|中卷|[（(]\s*中\s*[)）]|\s+中$)/u.test(foldedText)) {
    partKey = 'half:middle';
    isNonFirstPart = true;
  } else if (/(?:下篇|下集|下部|下卷|[（(]\s*下\s*[)）]|\s+下$)/u.test(foldedText)) {
    partKey = 'half:lower';
    isNonFirstPart = true;
  } else if (/(?:前篇|前编)/u.test(foldedText)) {
    partKey = 'half:front';
    isNonFirstPart = false;
  } else if (/(?:后篇|后编)/u.test(foldedText)) {
    partKey = 'half:back';
    isNonFirstPart = true;
  }

  // Part N / Pt.N
  const partNumMatch = /(?<![A-Za-z0-9])(?:Part|Pt)\.?\s*0*([1-9]\d?)(?![A-Za-z0-9])/iu.exec(foldedText);
  if (partNumMatch) {
    const n = Number(partNumMatch[1]);
    partKey = `part:${n}`;
    isNonFirstPart = n > 1;
  } else if (!partKey) {
    // 第一弹 / 第二弹 / 第2部 / 第2篇 / 第2集
    const ordMatch = /第([一二三四五六七八九十]|\d{1,2})[弹部篇集期季卷]/u.exec(foldedText);
    if (ordMatch) {
      const n = parseOrdinalToken(ordMatch[1]!);
      if (n !== null) {
        partKey = `ord:${n}`;
        isNonFirstPart = n > 1;
      }
    }
  }

  // Version markers: V1/V2/V3, Ver.1/Ver.2, 第2版 (strictly never matches VOL.<n> or 1V)
  const verMatch = /(?<![A-Za-z0-9])(?:VER\.?|V)\s*0*([1-9]\d?(?:\.\d+)?)(?![A-Za-z0-9])/iu.exec(foldedText);
  if (verMatch) {
    const rawNum = verMatch[1]!;
    versionKey = `v:${rawNum}`;
    isNonFirstVersion = Number.parseFloat(rawNum) > 1;
  } else {
    const cnVerMatch = /第([一二三四五六七八九十]|\d{1,2})版/u.exec(foldedText);
    if (cnVerMatch) {
      const n = parseOrdinalToken(cnVerMatch[1]!);
      if (n !== null) {
        versionKey = `v:${n}`;
        isNonFirstVersion = n > 1;
      }
    }
  }

  // Trailing edition letter A/B/C/D (e.g. "主题 A", "主题-B", "主题(C)", "女仆A", never "2B")
  const sepLetter = /(?:[\s\-_–—/(（])([A-D])(?:[)）])?\s*$/u.exec(foldedText);
  if (sepLetter) {
    editionLetter = sepLetter[1]!.toUpperCase();
  } else {
    const cjkLetter = /(?<=[\u3400-\u9FFF])([A-D])\s*$/u.exec(foldedText);
    if (cjkLetter) {
      editionLetter = cjkLetter[1]!.toUpperCase();
    }
  }

  return { partKey, isNonFirstPart, versionKey, isNonFirstVersion, editionLetter };
}

function stripLeadingUnlistedAliasParen(text: string): string {
  const m = /^[（(]([^()（）]{1,36})[）)][\s\-–—_:|：/.]*(.+)$/u.exec(text);
  if (!m) return text;
  const inner = m[1]!.trim();
  const rest = m[2]!.trim();
  if (rest.length < 2) return text;
  // Never strip if the parenthesized tag holds a date, part, version, or VOL marker
  if (
    /(?:20\d{2}|[01]?\d月|上|中|下|前|后|Part|Pt\.?|Ver\.?|V\d|VOL\.?)/iu.test(inner)
  ) {
    return text;
  }
  return rest;
}

const BONUS_MODIFIER_RE =
  /(?:^|[\s\-–—_+/|])(?:(?:附赠|含|附带|附)?特典|未公开|无圣光|纯享版?|完整版?|高清版?|花絮|自拍|合集|写真|套图|图集|月度订阅|月度|订阅|作品)(?=$|[\s\-–—_+/|])/gu;

const LEADING_OR_TRAILING_MODIFIER_RE =
  /^(?:月度订阅|月度|订阅|作品|特典|附特典|含特典|花絮)+|(?:附赠特典|含特典|附特典|特典|未公开|无圣光|纯享版?|完整版?|高清版?|花絮|自拍|作品)+$/gu;

function isValidTier3CoreKey(key: string): boolean {
  if ([...key].length < 2) return false;
  if (/^\d+$/u.test(key)) return false;
  if (STRUCTURAL_CORE_STOPWORDS.has(key)) return false;
  return true;
}

function isValidTier4CoreKey(key: string): boolean {
  if ([...key].length < 3) return false;
  if (/^\d+$/u.test(key)) return false;
  if (TIER4_CONTAINMENT_STOPWORDS.has(key)) return false;
  return true;
}

/**
 * Builds a complete v2 normalized title profile for either an upstream snapshot entry or a local Work title.
 */
export function buildNormalizedTitleProfile(
  raw: string,
  creatorMatcher: PreparedCreatorMatcher,
  options: { sourceOrderLabel?: string | null } = {}
): NormalizedTitleProfile {
  const { text: denoised, fallbackMedia } = stripRuntimeTitleNoise(raw);
  const folded = foldCjkAndHomophones(denoised);
  const volNumber = extractVolNumber(folded, options.sourceOrderLabel);
  const strippedCreator = stripCreatorAndOrderTokens(folded, creatorMatcher);
  const { normalizedText, date } = normalizeDatesAndExtract(strippedCreator);
  const partVersion = extractPartVersionSignature(strippedCreator);

  const tier1Key = strippedKeyAlreadyNfkc(normalizedText);

  // Tier 3 cores:
  // (a) Quoted book/corner-bracket titles 『...』 / 「...」 / 《...》
  const tier3CoreSet = new Set<string>();
  if (strippedCreator.includes('『') || strippedCreator.includes('「') || strippedCreator.includes('《')) {
    for (const m of strippedCreator.matchAll(/[『「《]([^』」》]{2,60})[』」》]/gu)) {
      const qKey = strippedKeyAlreadyNfkc(m[1]!);
      if (isValidTier3CoreKey(qKey)) {
        tier3CoreSet.add(qKey);
      }
    }
  }

  // (b) Date / optional unlisted leading paren / bonus-modifier stripped core
  let coreCandidate =
    normalizedText.startsWith('(') || normalizedText.startsWith('（')
      ? stripLeadingUnlistedAliasParen(normalizedText)
      : normalizedText;
  // Remove normalized date tokens (YYYY年M月, M月, YYYY年) and optional trailing 作品/期/套
  if (date.years.length > 0 || date.months.length > 0) {
    coreCandidate = coreCandidate
      .replace(/(?<!\d)20[1-3]\d年(?:[1-9]|1[0-2])月(?:作品|期|套)?/gu, ' ')
      .replace(/(?<![\d年])(?:[1-9]|1[0-2])月(?:作品|期|套)?/gu, ' ')
      .replace(/(?<!\d)20[1-3]\d年(?:作品)?/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  }

  const beforeBonus = strippedKeyAlreadyNfkc(coreCandidate);
  if (isValidTier3CoreKey(beforeBonus)) {
    tier3CoreSet.add(beforeBonus);
  }

  const afterBonusText = coreCandidate
    .replace(BONUS_MODIFIER_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const afterBonusKey = strippedKeyAlreadyNfkc(afterBonusText).replace(LEADING_OR_TRAILING_MODIFIER_RE, '');
  if (isValidTier3CoreKey(afterBonusKey)) {
    tier3CoreSet.add(afterBonusKey);
  }

  const preferredCore = isValidTier4CoreKey(afterBonusKey)
    ? afterBonusKey
    : isValidTier4CoreKey(beforeBonus)
      ? beforeBonus
      : '';

  return {
    raw,
    fallbackMedia,
    volNumber,
    date,
    partVersion,
    tier1Key,
    tier3Cores: [...tier3CoreSet],
    tier4Core: preferredCore
  };
}

/**
 * Hard Date Conflict Veto:
 * If both sides explicitly declare a year and they differ, OR both explicitly declare a month and they differ, veto!
 */
export function hasDateConflict(a: DateSignature, b: DateSignature): boolean {
  if (a.years.length > 0 && b.years.length > 0) {
    const shareYear = a.years.some((y) => b.years.includes(y));
    if (!shareYear) return true;
  }
  if (a.months.length > 0 && b.months.length > 0) {
    const shareMonth = a.months.some((m) => b.months.includes(m));
    if (!shareMonth) return true;
  }
  return false;
}

export function hasSameMonthCorroboration(a: DateSignature, b: DateSignature): boolean {
  if (hasDateConflict(a, b)) return false;
  if (a.months.length === 0 || b.months.length === 0) return false;
  return a.months.some((m) => b.months.includes(m));
}

/**
 * Hard Part/Version Conflict Veto:
 * Vetoes conflicting 上篇/下篇, Part 1/2, V1/V2/V3, Ver.1/2, 第一弹/第二弹, trailing edition A/B/C/D.
 * When strictAsymmetric=true (used for Tier 2/3/4), also vetoes when one side explicitly carries a non-first
 * part/version/edition (e.g. 下篇, Part 2, V2, B) while the other side carries none.
 */
export function hasPartVersionConflict(
  a: PartVersionSignature,
  b: PartVersionSignature,
  options: { strictAsymmetric?: boolean } = {}
): boolean {
  if (a.partKey && b.partKey && a.partKey !== b.partKey) return true;
  if (a.versionKey && b.versionKey && a.versionKey !== b.versionKey) return true;
  if (a.editionLetter && b.editionLetter && a.editionLetter !== b.editionLetter) return true;

  if (options.strictAsymmetric) {
    if ((a.partKey && !b.partKey && a.isNonFirstPart) || (!a.partKey && b.partKey && b.isNonFirstPart)) {
      return true;
    }
    if ((a.versionKey && !b.versionKey && a.isNonFirstVersion) || (!a.versionKey && b.versionKey && b.isNonFirstVersion)) {
      return true;
    }
    if (
      (a.editionLetter && !b.editionLetter && a.editionLetter !== 'A') ||
      (!a.editionLetter && b.editionLetter && b.editionLetter !== 'A')
    ) {
      return true;
    }
  }

  return false;
}

/**
 * Pure-integer Media Count Corroboration Guard (zero string allocation; used for Tier 3, Tier 4 pre-pruning, and UI badge).
 * - 'standard' (Tier 3 & UI badge): |upP - locP| <= max(5, 12%)
 * - 'strict' (Tier 4):              |upP - locP| <= max(4, 9%)
 * Also handles mixed-pack counts (upP ~= locP + locV) and pure video sets (upP == null && upV > 0 && locP <= 5 && |upV - locV| <= 1).
 */
export function isMediaCountCorroborated(
  upImages: number | null,
  upVideos: number | null,
  locImages: number | null,
  locVideos: number | null,
  mode: 'standard' | 'strict' = 'standard'
): boolean {
  if (locImages === null && locVideos === null) return false;
  const lp = locImages ?? 0;
  const lv = locVideos ?? 0;
  if (lp === 0 && lv === 0) return false;

  const absTol = mode === 'strict' ? 4 : 5;
  const relTol = mode === 'strict' ? 0.09 : 0.12;

  // Case 1: Pure video set
  if (upImages === null && upVideos !== null && upVideos > 0) {
    return lp <= 5 && lv > 0 && Math.abs(upVideos - lv) <= 1;
  }

  // Case 2: Image set (with optional videos)
  if (upImages !== null && upImages > 0) {
    const tol = Math.max(absTol, upImages * relTol);
    const directImgOk = Math.abs(upImages - lp) <= tol;
    const mixedPackOk = (upVideos === null || upVideos === 0) && lv > 0 && Math.abs(upImages - (lp + lv)) <= tol;
    // Upstream occasionally counts GIF/short clips under V while local indexes GIFs under image_count
    const mixedGifPackOk = upVideos !== null && upVideos > 0 && lv === 0 && Math.abs(upImages + upVideos - lp) <= tol;

    if (!directImgOk && !mixedPackOk && !mixedGifPackOk) {
      return false;
    }

    // If upstream explicitly declares many videos, reject wildly incompatible video counts (e.g. 60P 15V vs 60P 0V)
    if (directImgOk && !mixedGifPackOk && upVideos !== null && upVideos > 0) {
      const videoTol = Math.max(2, Math.ceil(upVideos * 0.35));
      if (lv > 0) {
        return Math.abs(upVideos - lv) <= videoTol;
      }
      return upVideos <= Math.max(4, Math.ceil(upImages * 0.15));
    }

    return true;
  }

  return false;
}

/**
 * Tier 4 core containment check (MUST be called ONLY AFTER integer media corroboration and date/part veto!).
 * Enforces: shorter.length >= 3, shorter.length / longer.length >= 0.40, and non-stopword shorter core.
 */
export function matchesCorroboratedContainment(coreA: string, coreB: string): boolean {
  if (!coreA || !coreB) return false;
  let shorter = coreA;
  let longer = coreB;
  if (shorter.length > longer.length) {
    shorter = coreB;
    longer = coreA;
  }
  const shorterLen = [...shorter].length;
  const longerLen = [...longer].length;
  if (shorterLen < 3 || longerLen === 0) return false;
  if (shorterLen / longerLen < 0.4) return false;
  if (!isValidTier4CoreKey(shorter)) return false;
  return longer.includes(shorter);
}
