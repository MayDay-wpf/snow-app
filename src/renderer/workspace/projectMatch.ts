import type { ProjectFrecencyEntry } from "./projectWorkspaceStore";
import { frecencyScore } from "./projectWorkspaceStore";

const CJK_PATTERN = /[\u3400-\u9fff]/;

const ANCHOR_CANDIDATES: Record<string, string> = {
  a: "阿啊吖腌",
  b: "八巴吧芭拔把爸白百北贝本比笔必边变表别并波伯不布步",
  c: "擦才采菜参残草册层叉查茶差产长常厂唱朝车陈成城吃出川传春词次从村错",
  d: "搭答大打达带代单但当党刀到得的地等低点电东动都读对多",
  e: "蛾额饿恩儿而二",
  f: "发法番反方飞非分风夫服府复",
  g: "噶该改干刚高告哥格个给根更工公共狗古故关光归国",
  h: "哈还海含汉好号合和河黑很红后胡湖户花华化怀欢黄回会活火",
  j: "击机基几己记家加假间见江将交角脚叫教接街节结解金今进京经井九就居局举句军",
  k: "喀卡开看康考科可克客课肯空口苦快宽况亏困",
  l: "垃拉啦来兰蓝老乐雷冷李里理力立连联脸练良两量了列林临另六龙楼路论罗落",
  m: "妈麻马吗买卖满毛么没每美门们米面民明名么木目",
  n: "拿哪那内能你年念娘鸟您宁牛农弄努女暖",
  o: "哦噢喔",
  p: "啪怕拍排派盘旁跑朋批片品平评破普",
  q: "期七其奇起气汽千前钱强桥切亲轻情请穷求区取去全权却群",
  r: "然燃让热人认任日容如入软",
  s: "撒三色森上少社谁身什生声师十时识实使世事是手书数树水说思四送苏算虽所",
  t: "塌他她它台太谈唐堂讨特提题天条听停通同头图土团推退",
  w: "挖哇娃瓦歪外弯完晚万王网往忘危威微为围伟卫未位温文问翁我握乌屋无五武务物",
  x: "夕兮西希昔吸溪喜系细习席洗先现县想向小校些写谢新心信星行兴学雪寻",
  y: "压呀牙亚烟言严研眼阳样要也业一衣已以意因应英营用友有又于鱼语育元员原远院月阅云运",
  z: "匝杂再在咱早造则怎增扎找照者这真正政知之直只指中周主住转装状准子字自总走组最作",
};

const POLYPHONE_INITIALS: Record<string, string[]> = {
  长: ["c", "z"],
  重: ["z", "c"],
  厦: ["x", "s"],
  行: ["x", "h"],
  乐: ["l", "y"],
  藏: ["c", "z"],
  曾: ["z", "c"],
  解: ["j", "x"],
  仇: ["c", "q"],
  区: ["q", "o"],
  查: ["c", "z"],
  单: ["d", "s"],
  车: ["c", "j"],
  石: ["s", "d"],
  会: ["h", "k"],
  折: ["z", "s"],
  尉: ["w", "y"],
  繁: ["f", "p"],
  种: ["z", "c"],
  秘: ["m", "b"],
  朝: ["c", "z"],
  传: ["c", "z"],
  沈: ["s", "c"],
  奇: ["q", "j"],
  调: ["d", "t"],
  系: ["x", "j"],
  率: ["l", "s"],
  龟: ["g", "j"],
  贾: ["j", "g"],
  圈: ["q", "j"],
  降: ["j", "x"],
  强: ["q", "j"],
};

let collator: Intl.Collator | null = null;
try {
  collator = new Intl.Collator("zh-Hans-u-co-pinyin", {
    sensitivity: "base",
    usage: "sort",
  });
} catch {
  collator = null;
}

type Anchor = { letter: string; char: string };

const anchors: Anchor[] = (() => {
  if (!collator) {
    return [];
  }
  const sortCollator = collator;
  const entries: Anchor[] = Object.entries(ANCHOR_CANDIDATES).map(
    ([letter, candidates]) => {
      let min = candidates[0];
      for (const char of candidates) {
        if (sortCollator.compare(char, min) < 0) {
          min = char;
        }
      }
      return { letter, char: min };
    },
  );
  return entries.sort((left, right) =>
    sortCollator.compare(left.char, right.char),
  );
})();

const initialCache = new Map<string, string[]>();

const computeInitials = (char: string): string[] => {
  if (!CJK_PATTERN.test(char)) {
    return [char.toLowerCase()];
  }
  const extra = POLYPHONE_INITIALS[char];
  if (!collator || anchors.length === 0) {
    return extra ?? ["a"];
  }
  let low = 0;
  let high = anchors.length - 1;
  let letter = anchors[0].letter;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (collator.compare(char, anchors[mid].char) >= 0) {
      letter = anchors[mid].letter;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (!extra) {
    return [letter];
  }
  return [...new Set([letter, ...extra])];
};

const getCharInitials = (char: string): string[] => {
  const cached = initialCache.get(char);
  if (cached) {
    return cached;
  }
  const initials = computeInitials(char);
  initialCache.set(char, initials);
  return initials;
};

const MAX_VARIANTS = 16;

const getPinyinInitialVariants = (text: string): string[] => {
  let variants = [""];
  for (const char of text) {
    if (variants.length === 0) {
      break;
    }
    const initials = getCharInitials(char);
    const next: string[] = [];
    for (const variant of variants) {
      for (const initial of initials) {
        next.push(variant + initial);
        if (next.length >= MAX_VARIANTS) {
          break;
        }
      }
      if (next.length >= MAX_VARIANTS) {
        break;
      }
    }
    variants = next;
  }
  return variants;
};

const getWordInitials = (text: string): string =>
  text
    .split(/[\s\-_./\\:]+/)
    .filter(Boolean)
    .map((word) => word[0]?.toLowerCase() ?? "")
    .join("");

const isSubsequence = (query: string, target: string): boolean => {
  if (!query) {
    return true;
  }
  let index = 0;
  for (const char of target) {
    if (char === query[index]) {
      index += 1;
      if (index === query.length) {
        return true;
      }
    }
  }
  return false;
};

const scoreTextMatch = (text: string, query: string): number => {
  const normalizedText = text.toLowerCase();
  const normalizedQuery = query.toLowerCase();
  if (!normalizedQuery) {
    return 0;
  }
  if (normalizedText === normalizedQuery) {
    return 1200;
  }
  if (normalizedText.startsWith(normalizedQuery)) {
    return 1000 - normalizedText.length;
  }
  const index = normalizedText.indexOf(normalizedQuery);
  if (index >= 0) {
    return 800 - index * 4 - normalizedText.length;
  }
  const wordInitials = getWordInitials(text);
  if (wordInitials.startsWith(normalizedQuery)) {
    return 700;
  }
  const pinyinVariants = getPinyinInitialVariants(text);
  for (const variant of pinyinVariants) {
    if (variant.startsWith(normalizedQuery)) {
      return 650;
    }
  }
  for (const variant of pinyinVariants) {
    if (variant.includes(normalizedQuery)) {
      return 550;
    }
  }
  if (wordInitials.includes(normalizedQuery)) {
    return 450;
  }
  if (isSubsequence(normalizedQuery, normalizedText)) {
    return 300;
  }
  return 0;
};

export type ProjectMatchInput = {
  name: string;
  path: string;
  tags: string[];
};

export const scoreProjectMatch = (
  project: ProjectMatchInput,
  query: string,
): number => {
  const normalized = query.trim();
  if (!normalized) {
    return 0;
  }
  const nameScore = scoreTextMatch(project.name, normalized) * 2;
  const pathScore = scoreTextMatch(project.path, normalized);
  const tagScore = project.tags.reduce(
    (best, tag) => Math.max(best, scoreTextMatch(tag, normalized) * 0.8),
    0,
  );
  return Math.max(nameScore, pathScore, tagScore);
};

export type FrecencySortInput = {
  projectId: string;
  name: string;
  path: string;
  tags: string[];
  updatedAtMs: number;
  archived: boolean;
};

export const sortProjectsByFrecency = <T extends FrecencySortInput>(
  items: T[],
  options: {
    query?: string;
    frecency: Record<string, ProjectFrecencyEntry>;
    now?: number;
  },
): T[] => {
  const now = options.now ?? Date.now();
  const query = options.query?.trim() ?? "";
  return [...items].sort((left, right) => {
    if (left.archived !== right.archived) {
      return left.archived ? 1 : -1;
    }
    if (query) {
      const leftScore = scoreProjectMatch(left, query);
      const rightScore = scoreProjectMatch(right, query);
      if (leftScore !== rightScore) {
        return rightScore - leftScore;
      }
    }
    const leftFrecency = frecencyScore(options.frecency[left.projectId], now);
    const rightFrecency = frecencyScore(options.frecency[right.projectId], now);
    if (leftFrecency !== rightFrecency) {
      return rightFrecency - leftFrecency;
    }
    if (left.updatedAtMs !== right.updatedAtMs) {
      return right.updatedAtMs - left.updatedAtMs;
    }
    return left.name.localeCompare(right.name);
  });
};
