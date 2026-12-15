import type { WorkTagMatchMode, WorkTagNamespace } from '../utils/work-tag-normalization.js';

export const BUILTIN_WORK_TAG_DICTIONARY_VERSION = '2026-12-v1';

export interface BuiltinWorkTagAliasSeed {
  readonly alias: string;
  readonly matchMode?: WorkTagMatchMode;
}

export interface BuiltinWorkTagSeed {
  readonly namespace: WorkTagNamespace;
  readonly slug: string;
  readonly displayName: string;
  readonly impliedTagSlug?: string;
  readonly isPinned?: boolean;
  readonly pinnedOrder?: number;
  readonly aliases?: readonly BuiltinWorkTagAliasSeed[];
}

function a(alias: string, matchMode: WorkTagMatchMode = 'auto'): BuiltinWorkTagAliasSeed {
  return { alias, matchMode };
}

/**
 * Strictly generic, public ACG / cosplay / costume / photography taxonomy seed dictionary.
 * Contains ZERO private creator names, ZERO private local titles, and ZERO bare numeric aliases.
 * Ambiguous cross-IP or common-noun character aliases are explicitly gated with `requires_ip`.
 */
export const BUILTIN_WORK_TAG_DICTIONARY: readonly BuiltinWorkTagSeed[] = [
  // =========================================================================
  // 1. IP (Franchises / Games / Anime)
  // =========================================================================
  {
    namespace: 'ip',
    slug: 'ip:genshin-impact',
    displayName: '原神',
    aliases: [a('Genshin Impact'), a('Genshin')]
  },
  {
    namespace: 'ip',
    slug: 'ip:honkai-star-rail',
    displayName: '崩坏：星穹铁道',
    aliases: [a('星穹铁道'), a('崩铁'), a('Honkai Star Rail'), a('Star Rail'), a('HSR')]
  },
  {
    namespace: 'ip',
    slug: 'ip:honkai-impact-3rd',
    displayName: '崩坏3',
    aliases: [a('崩坏3rd'), a('崩三'), a('Honkai Impact 3rd'), a('Honkai Impact')]
  },
  {
    namespace: 'ip',
    slug: 'ip:zenless-zone-zero',
    displayName: '绝区零',
    aliases: [a('Zenless Zone Zero'), a('ZZZ')]
  },
  {
    namespace: 'ip',
    slug: 'ip:azur-lane',
    displayName: '碧蓝航线',
    aliases: [a('Azur Lane'), a('舰B'), a('アズールレーン')]
  },
  {
    namespace: 'ip',
    slug: 'ip:arknights',
    displayName: '明日方舟',
    aliases: [a('Arknights'), a('アークナイツ')]
  },
  {
    namespace: 'ip',
    slug: 'ip:blue-archive',
    displayName: '蔚蓝档案',
    aliases: [a('Blue Archive'), a('碧蓝档案'), a('ブルーアーカイブ')]
  },
  {
    namespace: 'ip',
    slug: 'ip:nikke',
    displayName: '胜利女神：妮姬',
    aliases: [a('胜利女神'), a('妮姬'), a('NIKKE'), a('Goddess of Victory')]
  },
  {
    namespace: 'ip',
    slug: 'ip:fate-grand-order',
    displayName: 'Fate/Grand Order',
    aliases: [a('FGO'), a('Fate'), a('命运冠位指定')]
  },
  {
    namespace: 'ip',
    slug: 'ip:league-of-legends',
    displayName: '英雄联盟',
    aliases: [a('League of Legends'), a('LOL')]
  },
  {
    namespace: 'ip',
    slug: 'ip:nier',
    displayName: '尼尔：机械纪元',
    aliases: [a('尼尔'), a('NieR Automata'), a('NieR')]
  },
  {
    namespace: 'ip',
    slug: 'ip:evangelion',
    displayName: '新世纪福音战士',
    aliases: [a('EVA'), a('Evangelion'), a('福音战士')]
  },
  {
    namespace: 'ip',
    slug: 'ip:chainsaw-man',
    displayName: '电锯人',
    aliases: [a('链锯人'), a('Chainsaw Man')]
  },
  {
    namespace: 'ip',
    slug: 'ip:spy-x-family',
    displayName: '间谍过家家',
    aliases: [a('Spy x Family'), a('SPY×FAMILY')]
  },
  {
    namespace: 'ip',
    slug: 'ip:frieren',
    displayName: '葬送的芙莉莲',
    aliases: [a('Frieren')]
  },
  {
    namespace: 'ip',
    slug: 'ip:demon-slayer',
    displayName: '鬼灭之刃',
    aliases: [a('Demon Slayer'), a('Kimetsu no Yaiba')]
  },
  {
    namespace: 'ip',
    slug: 'ip:jujutsu-kaisen',
    displayName: '咒术回战',
    aliases: [a('Jujutsu Kaisen')]
  },
  {
    namespace: 'ip',
    slug: 'ip:one-piece',
    displayName: '海贼王',
    aliases: [a('航海王'), a('One Piece')]
  },
  {
    namespace: 'ip',
    slug: 'ip:re-zero',
    displayName: 'Re：从零开始的异世界生活',
    aliases: [a('从零开始的异世界生活'), a('ReZero'), a('Re:Zero')]
  },
  {
    namespace: 'ip',
    slug: 'ip:sword-art-online',
    displayName: '刀剑神域',
    aliases: [a('Sword Art Online'), a('SAO')]
  },
  {
    namespace: 'ip',
    slug: 'ip:love-live',
    displayName: 'Love Live!',
    aliases: [a('LoveLive'), a('Love Live')]
  },
  {
    namespace: 'ip',
    slug: 'ip:vocaloid',
    displayName: 'Vocaloid',
    aliases: [a('V家')]
  },
  {
    namespace: 'ip',
    slug: 'ip:touhou-project',
    displayName: '东方Project',
    aliases: [a('东方', 'search_only'), a('东方系列'), a('Touhou')]
  },
  {
    namespace: 'ip',
    slug: 'ip:final-fantasy-vii',
    displayName: '最终幻想7',
    aliases: [a('最终幻想VII'), a('Final Fantasy VII'), a('Final Fantasy 7'), a('FF7')]
  },
  {
    namespace: 'ip',
    slug: 'ip:resident-evil',
    displayName: '生化危机',
    aliases: [a('Resident Evil'), a('Biohazard')]
  },
  {
    namespace: 'ip',
    slug: 'ip:street-fighter',
    displayName: '街头霸王',
    aliases: [a('街霸'), a('Street Fighter')]
  },
  {
    namespace: 'ip',
    slug: 'ip:dead-or-alive',
    displayName: '死或生',
    aliases: [a('Dead or Alive'), a('DOA')]
  },
  {
    namespace: 'ip',
    slug: 'ip:my-dress-up-darling',
    displayName: '更衣人偶坠入爱河',
    aliases: [a('恋上换装娃娃'), a('My Dress-Up Darling')]
  },
  {
    namespace: 'ip',
    slug: 'ip:oshi-no-ko',
    displayName: '我推的孩子',
    aliases: [a('Oshi no Ko')]
  },
  {
    namespace: 'ip',
    slug: 'ip:girls-frontline',
    displayName: '少女前线',
    aliases: [a('少前'), a('Girls Frontline'), a('GFL')]
  },
  {
    namespace: 'ip',
    slug: 'ip:wuthering-waves',
    displayName: '鸣潮',
    aliases: [a('Wuthering Waves')]
  },
  {
    namespace: 'ip',
    slug: 'ip:snowbreak',
    displayName: '尘白禁区',
    aliases: [a('Snowbreak')]
  },
  {
    namespace: 'ip',
    slug: 'ip:punishing-gray-raven',
    displayName: '战双帕弥什',
    aliases: [a('战双'), a('Punishing Gray Raven')]
  },
  {
    namespace: 'ip',
    slug: 'ip:granblue-fantasy',
    displayName: '碧蓝幻想',
    aliases: [a('Granblue Fantasy'), a('GBF')]
  },
  {
    namespace: 'ip',
    slug: 'ip:uma-musume',
    displayName: '赛马娘',
    aliases: [a('闪耀优俊少女'), a('Uma Musume')]
  },
  {
    namespace: 'ip',
    slug: 'ip:persona-5',
    displayName: '女神异闻录5',
    aliases: [a('Persona 5'), a('P5R')]
  },
  {
    namespace: 'ip',
    slug: 'ip:overwatch',
    displayName: '守望先锋',
    aliases: [a('Overwatch')]
  },
  {
    namespace: 'ip',
    slug: 'ip:honor-of-kings',
    displayName: '王者荣耀',
    aliases: [a('Honor of Kings')]
  },
  {
    namespace: 'ip',
    slug: 'ip:overlord',
    displayName: 'Overlord',
    aliases: [a('不死者之王')]
  },
  {
    namespace: 'ip',
    slug: 'ip:lycoris-recoil',
    displayName: '莉可丽丝',
    aliases: [a('Lycoris Recoil')]
  },
  {
    namespace: 'ip',
    slug: 'ip:king-of-fighters',
    displayName: '拳皇',
    aliases: [a('King of Fighters'), a('KOF')]
  },
  {
    namespace: 'ip',
    slug: 'ip:kantai-collection',
    displayName: '舰队Collection',
    aliases: [a('舰娘'), a('舰C'), a('KanColle')]
  },
  {
    namespace: 'ip',
    slug: 'ip:darling-in-the-franxx',
    displayName: 'Darling in the Franxx',
    aliases: [a('国家队')]
  },
  {
    namespace: 'ip',
    slug: 'ip:cyberpunk-edgerunners',
    displayName: '赛博朋克：边缘行者',
    aliases: [a('边缘行者'), a('Cyberpunk Edgerunners')]
  },
  {
    namespace: 'ip',
    slug: 'ip:naruto',
    displayName: '火影忍者',
    aliases: [a('Naruto')]
  },

  // =========================================================================
  // 2. CHARACTER (Single-hop implied_tag_slug -> IP)
  // =========================================================================
  // Genshin Impact
  { namespace: 'character', slug: 'character:raiden-shogun', displayName: '雷电将军', impliedTagSlug: 'ip:genshin-impact', aliases: [a('影', 'search_only'), a('雷神', 'requires_ip'), a('Raiden Shogun')] },
  { namespace: 'character', slug: 'character:kamisato-ayaka', displayName: '神里绫华', impliedTagSlug: 'ip:genshin-impact', aliases: [a('绫华'), a('Kamisato Ayaka'), a('Ayaka')] },
  { namespace: 'character', slug: 'character:ganyu', displayName: '甘雨', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Ganyu')] },
  { namespace: 'character', slug: 'character:hu-tao', displayName: '胡桃', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Hu Tao'), a('Hutao')] },
  { namespace: 'character', slug: 'character:keqing', displayName: '刻晴', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Keqing')] },
  { namespace: 'character', slug: 'character:eula', displayName: '优菈', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Eula')] },
  { namespace: 'character', slug: 'character:shenhe', displayName: '申鹤', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Shenhe')] },
  { namespace: 'character', slug: 'character:yelan', displayName: '夜兰', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Yelan')] },
  { namespace: 'character', slug: 'character:yae-miko', displayName: '八重神子', impliedTagSlug: 'ip:genshin-impact', aliases: [a('神子', 'requires_ip'), a('Yae Miko')] },
  { namespace: 'character', slug: 'character:furina', displayName: '芙宁娜', impliedTagSlug: 'ip:genshin-impact', aliases: [a('芙芙', 'requires_ip'), a('水神', 'requires_ip'), a('Furina')] },
  { namespace: 'character', slug: 'character:nahida', displayName: '纳西妲', impliedTagSlug: 'ip:genshin-impact', aliases: [a('草神', 'requires_ip'), a('Nahida')] },
  { namespace: 'character', slug: 'character:navia', displayName: '娜维娅', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Navia')] },
  { namespace: 'character', slug: 'character:clorinde', displayName: '克洛琳德', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Clorinde')] },
  { namespace: 'character', slug: 'character:arlecchino', displayName: '阿蕾奇诺', impliedTagSlug: 'ip:genshin-impact', aliases: [a('仆人', 'requires_ip'), a('Arlecchino')] },
  { namespace: 'character', slug: 'character:nilou', displayName: '妮露', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Nilou')] },
  { namespace: 'character', slug: 'character:mona', displayName: '莫娜', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Mona', 'requires_ip')] },
  { namespace: 'character', slug: 'character:ningguang', displayName: '凝光', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Ningguang')] },
  { namespace: 'character', slug: 'character:sangonomiya-kokomi', displayName: '珊瑚宫心海', impliedTagSlug: 'ip:genshin-impact', aliases: [a('心海'), a('Kokomi')] },
  { namespace: 'character', slug: 'character:yoimiya', displayName: '宵宫', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Yoimiya')] },
  { namespace: 'character', slug: 'character:fischl', displayName: '菲谢尔', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Fischl')] },
  { namespace: 'character', slug: 'character:barbara', displayName: '芭芭拉', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Barbara', 'requires_ip')] },
  { namespace: 'character', slug: 'character:mavuika', displayName: '玛薇卡', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Mavuika')] },
  { namespace: 'character', slug: 'character:citlali', displayName: '茜特菈莉', impliedTagSlug: 'ip:genshin-impact', aliases: [a('Citlali')] },

  // Honkai: Star Rail
  { namespace: 'character', slug: 'character:kafka', displayName: '卡芙卡', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Kafka')] },
  { namespace: 'character', slug: 'character:silver-wolf', displayName: '银狼', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Silver Wolf')] },
  { namespace: 'character', slug: 'character:march-7th', displayName: '三月七', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('March 7th')] },
  { namespace: 'character', slug: 'character:jingliu', displayName: '镜流', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Jingliu')] },
  { namespace: 'character', slug: 'character:ruan-mei', displayName: '阮梅', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('阮·梅'), a('Ruan Mei')] },
  { namespace: 'character', slug: 'character:acheron', displayName: '黄泉', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Acheron')] },
  { namespace: 'character', slug: 'character:black-swan', displayName: '黑天鹅 (星穹铁道)', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('黑天鹅', 'requires_ip'), a('Black Swan', 'requires_ip')] },
  { namespace: 'character', slug: 'character:sparkle-hsr', displayName: '花火 (星穹铁道)', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('花火', 'requires_ip'), a('Sparkle', 'requires_ip')] },
  { namespace: 'character', slug: 'character:firefly-hsr', displayName: '流萤 (星穹铁道)', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('流萤', 'requires_ip'), a('Firefly', 'requires_ip')] },
  { namespace: 'character', slug: 'character:robin-hsr', displayName: '知更鸟 (星穹铁道)', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('知更鸟', 'requires_ip'), a('Robin', 'requires_ip')] },
  { namespace: 'character', slug: 'character:feixiao', displayName: '飞霄', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Feixiao')] },
  { namespace: 'character', slug: 'character:himeko', displayName: '姬子', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Himeko', 'requires_ip')] },
  { namespace: 'character', slug: 'character:topaz', displayName: '托帕', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Topaz', 'requires_ip')] },
  { namespace: 'character', slug: 'character:fu-xuan', displayName: '符玄', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('Fu Xuan')] },
  { namespace: 'character', slug: 'character:jade-hsr', displayName: '翡翠 (星穹铁道)', impliedTagSlug: 'ip:honkai-star-rail', aliases: [a('翡翠', 'requires_ip')] },

  // Honkai Impact 3rd
  { namespace: 'character', slug: 'character:elysia', displayName: '爱莉希雅', impliedTagSlug: 'ip:honkai-impact-3rd', aliases: [a('Elysia')] },
  { namespace: 'character', slug: 'character:raiden-mei', displayName: '雷电芽衣', impliedTagSlug: 'ip:honkai-impact-3rd', aliases: [a('芽衣', 'requires_ip'), a('Raiden Mei')] },
  { namespace: 'character', slug: 'character:kiana', displayName: '琪亚娜', impliedTagSlug: 'ip:honkai-impact-3rd', aliases: [a('Kiana')] },
  { namespace: 'character', slug: 'character:bronya', displayName: '布洛妮娅', impliedTagSlug: 'ip:honkai-impact-3rd', aliases: [a('Bronya')] },
  { namespace: 'character', slug: 'character:rita-rossweisse', displayName: '丽塔·洛丝薇瑟', impliedTagSlug: 'ip:honkai-impact-3rd', aliases: [a('丽塔', 'requires_ip'), a('Rita', 'requires_ip')] },

  // Zenless Zone Zero
  { namespace: 'character', slug: 'character:ellen-joe', displayName: '艾莲·乔', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('艾莲'), a('鲨鱼妹'), a('Ellen Joe')] },
  { namespace: 'character', slug: 'character:zhu-yuan', displayName: '朱鸢', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('Zhu Yuan')] },
  { namespace: 'character', slug: 'character:jane-doe', displayName: '简·杜', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('Jane Doe')] },
  { namespace: 'character', slug: 'character:hoshimi-miyabi', displayName: '星见雅', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('Miyabi', 'requires_ip')] },
  { namespace: 'character', slug: 'character:burnice', displayName: '柏妮丝', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('Burnice')] },
  { namespace: 'character', slug: 'character:nicole-demara', displayName: '妮可·德玛拉', impliedTagSlug: 'ip:zenless-zone-zero', aliases: [a('妮可', 'requires_ip'), a('Nicole', 'requires_ip')] },

  // Azur Lane
  { namespace: 'character', slug: 'character:belfast', displayName: '贝尔法斯特', impliedTagSlug: 'ip:azur-lane', aliases: [a('贝法'), a('Belfast')] },
  { namespace: 'character', slug: 'character:taihou', displayName: '大凤', impliedTagSlug: 'ip:azur-lane', aliases: [a('Taihou')] },
  { namespace: 'character', slug: 'character:atago', displayName: '爱宕', impliedTagSlug: 'ip:azur-lane', aliases: [a('Atago')] },
  { namespace: 'character', slug: 'character:takao', displayName: '高雄 (碧蓝航线)', impliedTagSlug: 'ip:azur-lane', aliases: [a('高雄', 'requires_ip'), a('Takao', 'requires_ip')] },
  { namespace: 'character', slug: 'character:cheshire', displayName: '柴郡', impliedTagSlug: 'ip:azur-lane', aliases: [a('Cheshire', 'requires_ip')] },
  { namespace: 'character', slug: 'character:sirius-al', displayName: '天狼星 (碧蓝航线)', impliedTagSlug: 'ip:azur-lane', aliases: [a('天狼星', 'requires_ip'), a('Sirius', 'requires_ip')] },
  { namespace: 'character', slug: 'character:shinano', displayName: '信浓', impliedTagSlug: 'ip:azur-lane', aliases: [a('Shinano')] },
  { namespace: 'character', slug: 'character:bremerton', displayName: '布莱默顿', impliedTagSlug: 'ip:azur-lane', aliases: [a('Bremerton')] },
  { namespace: 'character', slug: 'character:st-louis-al', displayName: '圣路易斯 (碧蓝航线)', impliedTagSlug: 'ip:azur-lane', aliases: [a('圣路易斯', 'requires_ip'), a('St. Louis', 'requires_ip')] },
  { namespace: 'character', slug: 'character:formidable', displayName: '可畏', impliedTagSlug: 'ip:azur-lane', aliases: [a('Formidable', 'requires_ip')] },
  { namespace: 'character', slug: 'character:prinz-eugen', displayName: '欧根亲王', impliedTagSlug: 'ip:azur-lane', aliases: [a('欧根'), a('Prinz Eugen')] },
  { namespace: 'character', slug: 'character:agir', displayName: '埃吉尔', impliedTagSlug: 'ip:azur-lane', aliases: [a('Agir', 'requires_ip')] },
  { namespace: 'character', slug: 'character:new-jersey-al', displayName: '新泽西 (碧蓝航线)', impliedTagSlug: 'ip:azur-lane', aliases: [a('花园', 'requires_ip'), a('新泽西', 'requires_ip'), a('New Jersey', 'requires_ip')] },
  { namespace: 'character', slug: 'character:kashino', displayName: '樫野', impliedTagSlug: 'ip:azur-lane', aliases: [a('Kashino')] },
  { namespace: 'character', slug: 'character:implacable', displayName: '怨仇', impliedTagSlug: 'ip:azur-lane', aliases: [a('Implacable', 'requires_ip')] },

  // Arknights
  { namespace: 'character', slug: 'character:amiya', displayName: '阿米娅', impliedTagSlug: 'ip:arknights', aliases: [a('Amiya')] },
  { namespace: 'character', slug: 'character:exusiai', displayName: '能天使', impliedTagSlug: 'ip:arknights', aliases: [a('Exusiai')] },
  { namespace: 'character', slug: 'character:texas-ak', displayName: '德克萨斯', impliedTagSlug: 'ip:arknights', aliases: [a('Texas', 'requires_ip')] },
  { namespace: 'character', slug: 'character:lappland', displayName: '拉普兰德', impliedTagSlug: 'ip:arknights', aliases: [a('Lappland')] },
  { namespace: 'character', slug: 'character:skadi', displayName: '斯卡蒂', impliedTagSlug: 'ip:arknights', aliases: [a('浊心斯卡蒂'), a('Skadi')] },
  { namespace: 'character', slug: 'character:surtr', displayName: '史尔特尔', impliedTagSlug: 'ip:arknights', aliases: [a('42姐'), a('Surtr')] },
  { namespace: 'character', slug: 'character:mudrock', displayName: '泥岩', impliedTagSlug: 'ip:arknights', aliases: [a('Mudrock')] },
  { namespace: 'character', slug: 'character:chen-ak', displayName: '陈 (明日方舟)', impliedTagSlug: 'ip:arknights', aliases: [a('陈sir'), a('假日威龙陈')] },

  // Blue Archive
  { namespace: 'character', slug: 'character:shiroko', displayName: '砂狼白子', impliedTagSlug: 'ip:blue-archive', aliases: [a('白子', 'requires_ip'), a('Shiroko')] },
  { namespace: 'character', slug: 'character:asuna-ba', displayName: '一之濑明日奈', impliedTagSlug: 'ip:blue-archive', aliases: [a('明日奈', 'requires_ip'), a('Asuna', 'requires_ip')] },
  { namespace: 'character', slug: 'character:karin-ba', displayName: '角楯花凛', impliedTagSlug: 'ip:blue-archive', aliases: [a('花凛', 'requires_ip'), a('Karin', 'requires_ip')] },
  { namespace: 'character', slug: 'character:toki-ba', displayName: '飞鸟马时', impliedTagSlug: 'ip:blue-archive', aliases: [a('Toki', 'requires_ip')] },
  { namespace: 'character', slug: 'character:yuuka', displayName: '早濑优香', impliedTagSlug: 'ip:blue-archive', aliases: [a('优香', 'requires_ip'), a('Yuuka')] },
  { namespace: 'character', slug: 'character:kisaki', displayName: '龙华妃咲', impliedTagSlug: 'ip:blue-archive', aliases: [a('妃咲'), a('Kisaki')] },
  { namespace: 'character', slug: 'character:hina-ba', displayName: '空崎日奈', impliedTagSlug: 'ip:blue-archive', aliases: [a('日奈', 'requires_ip'), a('Hina', 'requires_ip')] },
  { namespace: 'character', slug: 'character:aru-ba', displayName: '陆八魔阿露', impliedTagSlug: 'ip:blue-archive', aliases: [a('阿露', 'requires_ip')] },
  { namespace: 'character', slug: 'character:rio-ba', displayName: '调月莉音', impliedTagSlug: 'ip:blue-archive', aliases: [a('莉音', 'requires_ip')] },

  // NIKKE
  { namespace: 'character', slug: 'character:rapi', displayName: '拉毗', impliedTagSlug: 'ip:nikke', aliases: [a('Rapi')] },
  { namespace: 'character', slug: 'character:anis', displayName: '阿妮斯', impliedTagSlug: 'ip:nikke', aliases: [a('Anis', 'requires_ip')] },
  { namespace: 'character', slug: 'character:viper-nikke', displayName: '毒蛇 (妮姬)', impliedTagSlug: 'ip:nikke', aliases: [a('毒蛇', 'requires_ip'), a('Viper', 'requires_ip')] },
  { namespace: 'character', slug: 'character:alice-nikke', displayName: '爱丽丝 (妮姬)', impliedTagSlug: 'ip:nikke', aliases: [a('爱丽丝', 'requires_ip'), a('Alice', 'requires_ip')] },
  { namespace: 'character', slug: 'character:scarlet-nikke', displayName: '红莲 (妮姬)', impliedTagSlug: 'ip:nikke', aliases: [a('红莲', 'requires_ip'), a('Scarlet', 'requires_ip')] },
  { namespace: 'character', slug: 'character:dorothy-nikke', displayName: '桃乐丝 (妮姬)', impliedTagSlug: 'ip:nikke', aliases: [a('桃乐丝', 'requires_ip'), a('Dorothy', 'requires_ip')] },
  { namespace: 'character', slug: 'character:noir-nikke', displayName: '诺亚尔', impliedTagSlug: 'ip:nikke', aliases: [a('Noir', 'requires_ip')] },
  { namespace: 'character', slug: 'character:blanc-nikke', displayName: '布兰儿', impliedTagSlug: 'ip:nikke', aliases: [a('Blanc', 'requires_ip')] },
  { namespace: 'character', slug: 'character:cinderella-nikke', displayName: '灰姑娘 (妮姬)', impliedTagSlug: 'ip:nikke', aliases: [a('灰姑娘', 'requires_ip'), a('Cinderella', 'requires_ip')] },

  // FGO
  { namespace: 'character', slug: 'character:artoria', displayName: '阿尔托莉雅', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('Saber'), a('黑呆'), a('呆毛王'), a('Artoria')] },
  { namespace: 'character', slug: 'character:jeanne-darc', displayName: '贞德', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('黑贞'), a('白贞'), a('Jeanne')] },
  { namespace: 'character', slug: 'character:mash', displayName: '玛修', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('Mash', 'requires_ip')] },
  { namespace: 'character', slug: 'character:scathach', displayName: '斯卡哈', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('师匠', 'requires_ip'), a('Scathach')] },
  { namespace: 'character', slug: 'character:tamamo', displayName: '玉藻前', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('Tamamo')] },
  { namespace: 'character', slug: 'character:shuten-douji', displayName: '酒吞童子', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('酒吞')] },
  { namespace: 'character', slug: 'character:ishtar', displayName: '伊斯塔尔', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('远坂凛'), a('Ishtar')] },
  { namespace: 'character', slug: 'character:morgan-fgo', displayName: '摩根 (FGO)', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('摩根', 'requires_ip'), a('Morgan', 'requires_ip')] },
  { namespace: 'character', slug: 'character:nero-fgo', displayName: '尼禄', impliedTagSlug: 'ip:fate-grand-order', aliases: [a('Nero', 'requires_ip')] },

  // League of Legends
  { namespace: 'character', slug: 'character:ahri', displayName: '阿狸', impliedTagSlug: 'ip:league-of-legends', aliases: [a('九尾妖狐'), a('Ahri')] },
  { namespace: 'character', slug: 'character:kaisa', displayName: '卡莎', impliedTagSlug: 'ip:league-of-legends', aliases: [a('Kaisa'), a("Kai'Sa")] },
  { namespace: 'character', slug: 'character:akali', displayName: '阿卡丽', impliedTagSlug: 'ip:league-of-legends', aliases: [a('Akali')] },
  { namespace: 'character', slug: 'character:seraphine', displayName: '萨勒芬妮', impliedTagSlug: 'ip:league-of-legends', aliases: [a('Seraphine')] },
  { namespace: 'character', slug: 'character:jinx', displayName: '金克丝', impliedTagSlug: 'ip:league-of-legends', aliases: [a('Jinx')] },
  { namespace: 'character', slug: 'character:caitlyn', displayName: '凯特琳', impliedTagSlug: 'ip:league-of-legends', aliases: [a('Caitlyn')] },

  // Classic Anime / Game Characters
  { namespace: 'character', slug: 'character:2b', displayName: '2B', impliedTagSlug: 'ip:nier', aliases: [a('寄叶二号B型'), a('YoRHa 2B')] },
  { namespace: 'character', slug: 'character:a2', displayName: 'A2 (尼尔)', impliedTagSlug: 'ip:nier', aliases: [a('YoRHa A2'), a('A2', 'requires_ip')] },
  { namespace: 'character', slug: 'character:rei-ayanami', displayName: '绫波丽', impliedTagSlug: 'ip:evangelion', aliases: [a('绫波零'), a('Rei Ayanami')] },
  { namespace: 'character', slug: 'character:asuka', displayName: '明日香', impliedTagSlug: 'ip:evangelion', aliases: [a('惣流明日香'), a('式波明日香'), a('Asuka')] },
  { namespace: 'character', slug: 'character:makima', displayName: '玛奇玛', impliedTagSlug: 'ip:chainsaw-man', aliases: [a('坏女人', 'search_only'), a('Makima')] },
  { namespace: 'character', slug: 'character:power-csm', displayName: '帕瓦', impliedTagSlug: 'ip:chainsaw-man', aliases: [a('Power', 'requires_ip')] },
  { namespace: 'character', slug: 'character:reze', displayName: '蕾塞', impliedTagSlug: 'ip:chainsaw-man', aliases: [a('Reze')] },
  { namespace: 'character', slug: 'character:yor-forger', displayName: '约尔', impliedTagSlug: 'ip:spy-x-family', aliases: [a('约尔·福杰'), a('Yor Forger'), a('Yor', 'requires_ip')] },
  { namespace: 'character', slug: 'character:frieren', displayName: '芙莉莲', impliedTagSlug: 'ip:frieren', aliases: [a('Frieren')] },
  { namespace: 'character', slug: 'character:fern', displayName: '菲伦', impliedTagSlug: 'ip:frieren', aliases: [a('Fern', 'requires_ip')] },
  { namespace: 'character', slug: 'character:nezuko', displayName: '祢豆子', impliedTagSlug: 'ip:demon-slayer', aliases: [a('灶门祢豆子'), a('Nezuko')] },
  { namespace: 'character', slug: 'character:mitsuri', displayName: '甘露寺蜜璃', impliedTagSlug: 'ip:demon-slayer', aliases: [a('恋柱'), a('蜜璃'), a('Mitsuri')] },
  { namespace: 'character', slug: 'character:shinobu', displayName: '蝴蝶忍', impliedTagSlug: 'ip:demon-slayer', aliases: [a('虫柱'), a('Shinobu', 'requires_ip')] },
  { namespace: 'character', slug: 'character:rem', displayName: '雷姆', impliedTagSlug: 'ip:re-zero', aliases: [a('蕾姆'), a('Rem', 'requires_ip')] },
  { namespace: 'character', slug: 'character:ram', displayName: '拉姆 (Re:Zero)', impliedTagSlug: 'ip:re-zero', aliases: [a('拉姆', 'requires_ip'), a('Ram', 'requires_ip')] },
  { namespace: 'character', slug: 'character:emilia', displayName: '艾米莉亚', impliedTagSlug: 'ip:re-zero', aliases: [a('爱蜜莉雅'), a('Emilia', 'requires_ip')] },
  { namespace: 'character', slug: 'character:asuna-sao', displayName: '结城明日奈', impliedTagSlug: 'ip:sword-art-online', aliases: [a('亚丝娜'), a('Asuna', 'requires_ip')] },
  { namespace: 'character', slug: 'character:hatsune-miku', displayName: '初音未来', impliedTagSlug: 'ip:vocaloid', aliases: [a('初音'), a('Miku'), a('Hatsune Miku')] },
  { namespace: 'character', slug: 'character:tifa', displayName: '蒂法', impliedTagSlug: 'ip:final-fantasy-vii', aliases: [a('Tifa'), a('Tifa Lockhart')] },
  { namespace: 'character', slug: 'character:aerith', displayName: '爱丽丝 (FF7)', impliedTagSlug: 'ip:final-fantasy-vii', aliases: [a('Aerith'), a('爱丽丝', 'requires_ip')] },
  { namespace: 'character', slug: 'character:ada-wong', displayName: '艾达王', impliedTagSlug: 'ip:resident-evil', aliases: [a('Ada Wong')] },
  { namespace: 'character', slug: 'character:chun-li', displayName: '春丽', impliedTagSlug: 'ip:street-fighter', aliases: [a('Chun-Li'), a('Chun Li')] },
  { namespace: 'character', slug: 'character:cammy', displayName: '嘉米', impliedTagSlug: 'ip:street-fighter', aliases: [a('Cammy')] },
  { namespace: 'character', slug: 'character:marin-kitagawa', displayName: '喜多川海梦', impliedTagSlug: 'ip:my-dress-up-darling', aliases: [a('海梦'), a('Marin Kitagawa')] },
  { namespace: 'character', slug: 'character:ai-hoshino', displayName: '星野爱', impliedTagSlug: 'ip:oshi-no-ko', aliases: [a('Ai Hoshino')] },
  { namespace: 'character', slug: 'character:albedo', displayName: '雅儿贝德', impliedTagSlug: 'ip:overlord', aliases: [a('Albedo', 'requires_ip')] },
  { namespace: 'character', slug: 'character:mai-shiranui', displayName: '不知火舞', impliedTagSlug: 'ip:king-of-fighters', aliases: [a('Mai Shiranui')] },
  { namespace: 'character', slug: 'character:dva', displayName: 'D.Va', impliedTagSlug: 'ip:overwatch', aliases: [a('宋哈娜'), a('DVa')] },
  { namespace: 'character', slug: 'character:zero-two', displayName: 'Zero Two', impliedTagSlug: 'ip:darling-in-the-franxx', aliases: [a('零二')] },
  { namespace: 'character', slug: 'character:boa-hancock', displayName: '波雅·汉库克', impliedTagSlug: 'ip:one-piece', aliases: [a('女帝', 'requires_ip'), a('汉库克'), a('Boa Hancock')] },
  { namespace: 'character', slug: 'character:nami', displayName: '娜美', impliedTagSlug: 'ip:one-piece', aliases: [a('Nami', 'requires_ip')] },
  { namespace: 'character', slug: 'character:reimu', displayName: '博丽灵梦', impliedTagSlug: 'ip:touhou-project', aliases: [a('灵梦')] },
  { namespace: 'character', slug: 'character:sakuya', displayName: '十六夜咲夜', impliedTagSlug: 'ip:touhou-project', aliases: [a('咲夜')] },
  { namespace: 'character', slug: 'character:chisato', displayName: '锦木千束', impliedTagSlug: 'ip:lycoris-recoil', aliases: [a('千束')] },
  { namespace: 'character', slug: 'character:takina', displayName: '井之上泷奈', impliedTagSlug: 'ip:lycoris-recoil', aliases: [a('泷奈')] },
  { namespace: 'character', slug: 'character:lucy-cp', displayName: '露西 (边缘行者)', impliedTagSlug: 'ip:cyberpunk-edgerunners', aliases: [a('露西', 'requires_ip'), a('Lucy', 'requires_ip')] },
  { namespace: 'character', slug: 'character:changli', displayName: '长离', impliedTagSlug: 'ip:wuthering-waves', aliases: [a('Changli')] },
  { namespace: 'character', slug: 'character:jinhsi', displayName: '今汐', impliedTagSlug: 'ip:wuthering-waves', aliases: [a('Jinhsi')] },
  { namespace: 'character', slug: 'character:shorekeeper', displayName: '守岸人', impliedTagSlug: 'ip:wuthering-waves', aliases: [a('Shorekeeper')] },

  // =========================================================================
  // 3. COSTUME (Outfits / Uniforms)
  // =========================================================================
  { namespace: 'costume', slug: 'costume:maid', displayName: '女仆装', isPinned: true, pinnedOrder: 10, aliases: [a('女仆'), a('Maid'), a('Meido')] },
  { namespace: 'costume', slug: 'costume:bunny-girl', displayName: '兔女郎', isPinned: true, pinnedOrder: 20, aliases: [a('Bunny Girl'), a('Bunny')] },
  { namespace: 'costume', slug: 'costume:swimsuit', displayName: '泳装', isPinned: true, pinnedOrder: 30, aliases: [a('泳衣'), a('比基尼'), a('Bikini'), a('Swimsuit')] },
  { namespace: 'costume', slug: 'costume:sukumizu', displayName: '死库水', isPinned: true, pinnedOrder: 40, aliases: [a('校园泳衣'), a('Sukumizu')] },
  { namespace: 'costume', slug: 'costume:jk', displayName: 'JK制服', isPinned: true, pinnedOrder: 50, aliases: [a('JK'), a('水手服'), a('Sailor Uniform')] },
  { namespace: 'costume', slug: 'costume:qipao', displayName: '旗袍', isPinned: true, pinnedOrder: 60, aliases: [a('Cheongsam'), a('Qipao'), a('China Dress')] },
  { namespace: 'costume', slug: 'costume:kimono', displayName: '和服', isPinned: true, pinnedOrder: 70, aliases: [a('浴衣'), a('Kimono'), a('Yukata')] },
  { namespace: 'costume', slug: 'costume:hanfu', displayName: '汉服', aliases: [a('Hanfu')] },
  { namespace: 'costume', slug: 'costume:nun', displayName: '修女服', isPinned: true, pinnedOrder: 80, aliases: [a('修女'), a('Nun')] },
  { namespace: 'costume', slug: 'costume:wedding-dress', displayName: '婚纱', isPinned: true, pinnedOrder: 90, aliases: [a('花嫁'), a('新娘'), a('Bride'), a('Wedding Dress')] },
  { namespace: 'costume', slug: 'costume:ol', displayName: 'OL制服', aliases: [a('OL'), a('职场装'), a('秘书'), a('Office Lady')] },
  { namespace: 'costume', slug: 'costume:nurse', displayName: '护士服', aliases: [a('护士'), a('Nurse')] },
  { namespace: 'costume', slug: 'costume:police', displayName: '警服', aliases: [a('女警'), a('Police')] },
  { namespace: 'costume', slug: 'costume:stewardess', displayName: '空姐', aliases: [a('乘务员'), a('Stewardess')] },
  { namespace: 'costume', slug: 'costume:miko', displayName: '巫女服', aliases: [a('巫女'), a('Miko')] },
  { namespace: 'costume', slug: 'costume:gym-uniform', displayName: '体操服', aliases: [a('运动服'), a('布鲁马'), a('Bloomers')] },
  { namespace: 'costume', slug: 'costume:race-queen', displayName: '赛车女郎', aliases: [a('赛车娘'), a('Race Queen')] },
  { namespace: 'costume', slug: 'costume:lolita', displayName: '洛丽塔', aliases: [a('Lolita')] },
  { namespace: 'costume', slug: 'costume:lingerie', displayName: '内衣', isPinned: true, pinnedOrder: 100, aliases: [a('情趣内衣'), a('蕾丝内衣'), a('Lingerie')] },
  { namespace: 'costume', slug: 'costume:pajamas', displayName: '睡衣', aliases: [a('居家服'), a('Pajamas')] },
  { namespace: 'costume', slug: 'costume:latex', displayName: '胶衣', aliases: [a('皮衣'), a('紧身衣'), a('Bodysuit'), a('Latex')] },
  { namespace: 'costume', slug: 'costume:sweater', displayName: '毛衣', aliases: [a('针织衫'), a('Sweater')] },
  { namespace: 'costume', slug: 'costume:evening-gown', displayName: '礼服', aliases: [a('晚礼服'), a('旗袍礼服'), a('Evening Gown')] },
  { namespace: 'costume', slug: 'costume:chinese-zombie', displayName: '僵尸娘', aliases: [a('僵尸'), a('小僵尸'), a('Jiangshi')] },
  { namespace: 'costume', slug: 'costume:ballet', displayName: '芭蕾舞服', aliases: [a('芭蕾'), a('Ballet')] },
  { namespace: 'costume', slug: 'costume:competitive-swimsuit', displayName: '竞泳', aliases: [a('竞泳水着'), a('竞技泳衣')] },

  // =========================================================================
  // 4. THEME (Visual Motifs / Settings / Festivals / Accessories)
  // =========================================================================
  { namespace: 'theme', slug: 'theme:black-stockings', displayName: '黑丝', isPinned: true, pinnedOrder: 110, aliases: [a('黑色丝袜'), a('Black Stockings')] },
  { namespace: 'theme', slug: 'theme:white-stockings', displayName: '白丝', isPinned: true, pinnedOrder: 120, aliases: [a('白色丝袜'), a('White Stockings')] },
  { namespace: 'theme', slug: 'theme:fishnet', displayName: '渔网袜', aliases: [a('网袜'), a('Fishnet')] },
  { namespace: 'theme', slug: 'theme:cat-ears', displayName: '猫耳', aliases: [a('猫娘'), a('小猫'), a('Catgirl'), a('Neko')] },
  { namespace: 'theme', slug: 'theme:fox-ears', displayName: '狐娘', aliases: [a('狐狸'), a('九尾狐'), a('Fox Girl')] },
  { namespace: 'theme', slug: 'theme:succubus', displayName: '魅魔', aliases: [a('小恶魔'), a('恶魔'), a('Succubus'), a('Demon')] },
  { namespace: 'theme', slug: 'theme:angel', displayName: '天使', aliases: [a('堕天使'), a('Angel')] },
  { namespace: 'theme', slug: 'theme:onsen', displayName: '温泉', aliases: [a('浴室'), a('泡澡'), a('浴缸'), a('Onsen'), a('Bathroom')] },
  { namespace: 'theme', slug: 'theme:beach', displayName: '海边', aliases: [a('沙滩'), a('海滩'), a('泳池'), a('Beach'), a('Pool')] },
  { namespace: 'theme', slug: 'theme:school', displayName: '校园', aliases: [a('教室'), a('学妹'), a('School')] },
  { namespace: 'theme', slug: 'theme:ancient-style', displayName: '古风', aliases: [a('国风'), a('中式')] },
  { namespace: 'theme', slug: 'theme:gothic', displayName: '哥特', aliases: [a('暗黑'), a('Gothic')] },
  { namespace: 'theme', slug: 'theme:cyberpunk', displayName: '赛博朋克', aliases: [a('机能风'), a('Cyberpunk')] },
  { namespace: 'theme', slug: 'theme:christmas', displayName: '圣诞', aliases: [a('圣诞节'), a('圣诞装'), a('Christmas'), a('Xmas')] },
  { namespace: 'theme', slug: 'theme:halloween', displayName: '万圣节', aliases: [a('万圣'), a('Halloween')] },
  { namespace: 'theme', slug: 'theme:new-year', displayName: '新年', aliases: [a('春节'), a('贺岁'), a('拜年'), a('New Year')] },
  { namespace: 'theme', slug: 'theme:valentine', displayName: '情人节', aliases: [a('七夕'), a('Valentine')] },
  { namespace: 'theme', slug: 'theme:night-scene', displayName: '夜景', aliases: [a('夜拍'), a('街头'), a('Night Scene'), a('Night View')] },
  { namespace: 'theme', slug: 'theme:office', displayName: '办公室', aliases: [a('职场')] },
  { namespace: 'theme', slug: 'theme:glasses', displayName: '眼镜', aliases: [a('眼镜娘'), a('Glasses')] },

  // =========================================================================
  // 5. GENERAL (Cross-cutting Descriptors)
  // =========================================================================
  { namespace: 'general', slug: 'general:duo', displayName: '双人合拍', aliases: [a('双人'), a('联动')] },
  { namespace: 'general', slug: 'general:outdoor', displayName: '外景', aliases: [a('户外'), a('Outdoor')] },
  { namespace: 'general', slug: 'general:studio', displayName: '棚拍', aliases: [a('室内'), a('Studio')] },
  { namespace: 'general', slug: 'general:fitness', displayName: '运动健身', aliases: [a('健身'), a('瑜伽'), a('Fitness'), a('Yoga')] }
] as const;
