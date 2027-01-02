import type { Locale } from "../../shared/locale";

type TimeGreetingBucket =
  | "midnight"
  | "preDawn"
  | "dawn"
  | "earlyMorning"
  | "morning"
  | "lateMorning"
  | "noon"
  | "earlyAfternoon"
  | "lateAfternoon"
  | "dusk"
  | "evening"
  | "night";

// Each row is [zh-CN, en, zh-TW] — short prefixes with no trailing punctuation.
type GreetingPrefixRow = readonly [string, string, string];

const LOCALE_COLUMN: Record<Locale, 0 | 1 | 2> = {
  "zh-CN": 0,
  en: 1,
  "zh-TW": 2,
};

const BUCKET_RANGES: ReadonlyArray<{
  bucket: TimeGreetingBucket;
  startMinute: number;
}> = [
  { bucket: "midnight", startMinute: 0 },
  { bucket: "preDawn", startMinute: 150 },
  { bucket: "dawn", startMinute: 300 },
  { bucket: "earlyMorning", startMinute: 420 },
  { bucket: "morning", startMinute: 510 },
  { bucket: "lateMorning", startMinute: 630 },
  { bucket: "noon", startMinute: 720 },
  { bucket: "earlyAfternoon", startMinute: 810 },
  { bucket: "lateAfternoon", startMinute: 930 },
  { bucket: "dusk", startMinute: 1050 },
  { bucket: "evening", startMinute: 1170 },
  { bucket: "night", startMinute: 1350 },
];

const WEEKEND_EXTRA_BUCKETS: ReadonlySet<TimeGreetingBucket> = new Set([
  "dawn",
  "earlyMorning",
  "morning",
  "lateMorning",
  "noon",
  "earlyAfternoon",
  "lateAfternoon",
]);

const TIME_PREFIX_POOLS: Record<
  TimeGreetingBucket,
  ReadonlyArray<GreetingPrefixRow>
> = {
  midnight: [
    ["夜深了", "It's late", "夜深了"],
    ["午夜好", "Midnight", "午夜好"],
    ["过了零点", "Past midnight", "過了零點"],
    ["夜正浓", "Deep into the night", "夜正濃"],
    ["子夜时分", "Small hours", "子夜時分"],
    ["万籁俱寂", "All is quiet", "萬籟俱寂"],
    ["城市睡了", "The city's asleep", "城市睡了"],
    ["夜里很安静", "Quiet night hours", "夜裡很安靜"],
    ["零点已过", "Past twelve", "零點已過"],
    ["长夜未央", "The night is still young", "長夜未央"],
    ["夜色正深", "Night is deep", "夜色正深"],
    ["静夜如水", "Still as water", "靜夜如水"],
    ["月光正好", "Moonlight's out", "月光正好"],
    ["深夜时光", "Late-night hours", "深夜時光"],
    ["灯火阑珊", "Lights dimming low", "燈火闌珊"],
    ["子时未过", "Around midnight", "子時未過"],
    ["安静的夜", "A hushed night", "安靜的夜"],
    ["夜色正凉", "Cool night air", "夜色正涼"],
    ["深夜在线", "Burning midnight oil", "深夜在線"],
    ["四下无声", "Silence all around", "四下無聲"],
    ["晚夜班时刻", "Night-shift hours", "晚夜班時刻"],
    ["月上中天", "Moon high overhead", "月上中天"],
  ],
  preDawn: [
    ["凌晨好", "Early hours", "凌晨好"],
    ["天快亮了", "Almost daybreak", "天快亮了"],
    ["黎明之前", "Before dawn", "黎明之前"],
    ["破晓前", "Pre-dawn", "破曉前"],
    ["凌晨时分", "In the small hours", "凌晨時分"],
    ["长夜将尽", "The long night is ending", "長夜將盡"],
    ["夜色最深时", "Darkest hour", "夜色最深時"],
    ["寅时静谧", "In the quiet of yin hour", "寅時靜謐"],
    ["丑时夜深", "Dead of night", "丑時夜深"],
    ["鸡鸣之前", "Before the roosters", "雞鳴之前"],
    ["四野无声", "Silence outside", "四野無聲"],
    ["天际未明", "Sky still dark", "天際未明"],
    ["星光稀薄", "Stars fading out", "星光稀薄"],
    ["夜阑人静", "Late and still", "夜闌人靜"],
    ["东方未白", "East not yet pale", "東方未白"],
    ["暗夜将尽", "Darkness nearly done", "暗夜將盡"],
    ["微光未至", "Before first light", "微光未至"],
    ["守夜时刻", "Keeping watch", "守夜時刻"],
    ["孤灯未熄", "One lamp still on", "孤燈未熄"],
    ["未明时刻", "Before first light", "未明時刻"],
    ["寒夜更深", "Chilly small hours", "寒夜更深"],
    ["离天亮不远", "Morning isn't far", "離天亮不遠"],
  ],
  dawn: [
    ["早安", "Good morning", "早安"],
    ["天刚亮", "Just dawned", "天剛亮"],
    ["破晓好", "At first light", "破曉好"],
    ["晨光初现", "First rays are out", "晨光初現"],
    ["朝露未晞", "Dew still fresh", "朝露未晞"],
    ["卯时初光", "First light of mao hour", "卯時初光"],
    ["日出东方", "Sun rising in the east", "日出東方"],
    ["晨曦微露", "Dawn peeking through", "晨曦微露"],
    ["曙光正好", "Soft dawn light", "曙光正好"],
    ["清晨微凉", "Crisp early morning", "清晨微涼"],
    ["晓风拂面", "Cool morning breeze", "曉風拂面"],
    ["天光初开", "Sky opening up", "天光初開"],
    ["第一缕光", "First light of day", "第一縷光"],
    ["晨光熹微", "Soft pale dawn", "晨光熹微"],
    ["黎明之光", "Light of daybreak", "黎明之光"],
    ["清晨时分", "Early morning", "清晨時分"],
    ["万物初醒", "Everything waking", "萬物初醒"],
    ["朝霞映窗", "Rosy dawn at the window", "朝霞映窗"],
    ["晨安", "Morning peace", "晨安"],
    ["微亮时刻", "First glow outside", "微亮時刻"],
    ["破晓时分", "At daybreak", "破曉時分"],
    ["鸟雀初鸣", "First birdsong", "鳥雀初鳴"],
  ],
  earlyMorning: [
    ["早安", "Good morning", "早安"],
    ["早上好", "Morning", "早上好"],
    ["晨光正好", "Lovely morning light", "晨光正好"],
    ["辰时晨光", "Morning sunshine", "辰時晨光"],
    ["朝食时间", "Breakfast time", "朝食時間"],
    ["一日之计", "Start of a fresh day", "一日之計"],
    ["清晨好", "Early morning", "清晨好"],
    ["旭日初升", "Morning sun rising", "旭日初升"],
    ["阳光正好", "Sunlight's just right", "陽光正好"],
    ["朝气满满", "Fresh morning energy", "朝氣滿滿"],
    ["新天开启", "A brand-new day", "新天開啟"],
    ["晨风清爽", "Crisp morning air", "晨風清爽"],
    ["清早晨光", "Fresh morning glow", "清早晨光"],
    ["晨光洒落", "Sunlight spilling in", "晨光灑落"],
    ["早间好", "Morning", "早間好"],
    ["早餐时间", "Breakfast o'clock", "早餐時間"],
    ["朝阳初上", "Morning sun's up", "朝陽初上"],
    ["精神饱满", "Bright and early", "精神飽滿"],
    ["晨曦正好", "Morning rays aglow", "晨曦正好"],
    ["清晨启程", "Setting off early", "清晨啟程"],
    ["晨露微凉", "Cool morning dew", "晨露微涼"],
    ["早起好时光", "Good hour to be up", "早起好時光"],
  ],
  morning: [
    ["上午好", "Good morning", "上午好"],
    ["巳时正暖", "Warming up outside", "巳時正暖"],
    ["精力充沛", "Full of energy", "精力充沛"],
    ["时光正好", "Time feels right", "時光正好"],
    ["脑子清醒", "Clear-headed", "腦子清醒"],
    ["状态正佳", "In great form", "狀態正佳"],
    ["黄金上午", "Prime morning hours", "黃金上午"],
    ["晨光正盛", "Sun climbing high", "晨光正盛"],
    ["专注力满格", "Focus at full charge", "專注力滿格"],
    ["好状态上线", "Good form today", "好狀態上線"],
    ["思路清晰", "Thoughts running clear", "思路清晰"],
    ["能量满格", "Energy topped up", "能量滿格"],
    ["朝日正盛", "Bright morning sun", "朝日正盛"],
    ["明净上午", "Clear, bright morning", "明淨上午"],
    ["清朗时分", "Crisp daylight", "清朗時分"],
    ["效率时段", "High-focus hours", "效率時段"],
    ["上午时光", "Morning hours", "上午時光"],
    ["正适合开工", "Good time to dive in", "正適合開工"],
    ["万物明朗", "All bright and clear", "萬物明朗"],
    ["劲头正好", "Good momentum", "勁頭正好"],
    ["阳光渐暖", "Warming daylight", "陽光漸暖"],
    ["好状态时刻", "In the zone", "好狀態時刻"],
  ],
  lateMorning: [
    ["午前好", "Late morning", "午前好"],
    ["临近午时", "Nearing noon", "臨近午時"],
    ["快中午了", "Nearly noon", "快中午了"],
    ["日头渐高", "Sun climbing higher", "日頭漸高"],
    ["巳午之交", "Between si and wu hours", "巳午之交"],
    ["十点多的光", "Ten-o'clock light", "十點多的光"],
    ["正午将近", "Almost midday", "正午將近"],
    ["上午尾声", "Tail end of morning", "上午尾聲"],
    ["将近饭点", "Close to lunchtime", "將近飯點"],
    ["半上午时分", "Mid-morning", "半上午時分"],
    ["阳光正高", "Sun high up", "陽光正高"],
    ["离午餐不远", "Lunch isn't far", "離午餐不遠"],
    ["日近中天", "Sun nearing zenith", "日近中天"],
    ["午时将近", "Noon hour approaching", "午時將近"],
    ["上午过半", "Halfway through morning", "上午過半"],
    ["午间将至", "Midday on the way", "午間將至"],
    ["光明正盛", "Brightest daylight", "光明正盛"],
    ["近午时分", "Near noon", "近午時分"],
    ["十点多了", "Past ten", "十點多了"],
    ["快饭点了", "Almost lunch", "快飯點了"],
    ["上午收尾时", "Wrapping up the morning", "上午收尾時"],
    ["日色正好", "Daylight at its best", "日色正好"],
  ],
  noon: [
    ["中午好", "Good noon", "中午好"],
    ["正午好", "High noon", "正午好"],
    ["饭点到了", "Lunch o'clock", "飯點到了"],
    ["午时正阳", "Sun at its peak", "午時正陽"],
    ["日正当中", "Sun overhead", "日正當中"],
    ["午休时分", "Lunch break", "午休時分"],
    ["到饭点啦", "Time to eat", "到飯點啦"],
    ["阳光最盛", "Brightest hour", "陽光最盛"],
    ["日中时分", "Midday", "日中時分"],
    ["该吃饭啦", "Time for a bite", "該吃飯啦"],
    ["正午时光", "Midday hours", "正午時光"],
    ["小憩一下", "Take a breather", "小憩一下"],
    ["午间好", "Midday hello", "午間好"],
    ["午餐时间", "Lunchtime", "午餐時間"],
    ["阳光正烈", "Strong midday sun", "陽光正烈"],
    ["半日已过", "Half the day gone", "半日已過"],
    ["日中高照", "Sun high at noon", "日中高照"],
    ["吃饱再说", "Fuel up first", "吃飽再說"],
    ["午时小憩", "Midday pause", "午時小憩"],
    ["午间时光", "Midday break", "午間時光"],
    ["正阳时分", "Peak daylight", "正陽時分"],
    ["正午小憩", "Noon breather", "正午小憩"],
  ],
  earlyAfternoon: [
    ["午后好", "Good afternoon", "午後好"],
    ["午安", "Good afternoon", "午安"],
    ["未时慵懒", "Slow afternoon hours", "未時慵懶"],
    ["午后时光", "Afternoon hours", "午後時光"],
    ["刚睡醒吗", "Just woken up?", "剛睡醒嗎"],
    ["午后微困", "A little drowsy", "午後微睏"],
    ["慢热的下午", "Warming up slowly", "慢熱的下午"],
    ["午后暖阳", "Warm afternoon sun", "午後暖陽"],
    ["日影西斜", "Shadows tilting west", "日影西斜"],
    ["午后初起", "Afternoon waking up", "午後初起"],
    ["温柔午后", "Gentle afternoon", "溫柔午後"],
    ["闲静午后", "Quiet afternoon", "閒靜午後"],
    ["午后初醒", "Post-nap clarity", "午後初醒"],
    ["未时阳光", "Early p.m. sunshine", "未時陽光"],
    ["午后重启", "Rebooting after noon", "午後重啟"],
    ["暖洋洋的下午", "Cozy afternoon warmth", "暖洋洋的下午"],
    ["慢节奏午后", "Easy-paced afternoon", "慢節奏午後"],
    ["午后开场", "Afternoon kickoff", "午後開場"],
    ["犯困时刻", "The sleepy hour", "犯睏時刻"],
    ["午后两点", "Two-ish in the afternoon", "午後兩點"],
    ["半梦半醒间", "Half-awake hours", "半夢半醒間"],
    ["午后清醒时", "Waking back up", "午後清醒時"],
  ],
  lateAfternoon: [
    ["下午好", "Good afternoon", "下午好"],
    ["申时斜阳", "Low afternoon sun", "申時斜陽"],
    ["下午茶时间", "Afternoon tea time", "下午茶時間"],
    ["斜阳正好", "Golden slanting light", "斜陽正好"],
    ["午后过半", "Afternoon rolling on", "午後過半"],
    ["三四点的光", "Three-or-four light", "三四點的光"],
    ["斜阳入窗", "Slanting light indoors", "斜陽入窗"],
    ["申时暖阳", "Warm late-afternoon rays", "申時暖陽"],
    ["傍晚将近", "Evening drawing near", "傍晚將近"],
    ["光线温柔", "Soft afternoon light", "光線溫柔"],
    ["金色午后", "Golden afternoon", "金色午後"],
    ["四点光景", "Around four o'clock", "四點光景"],
    ["茶歇时刻", "Tea-break time", "茶歇時刻"],
    ["午后回神", "Afternoon second wind", "午後回神"],
    ["柔和光线", "Gentle glow", "柔和光線"],
    ["日影渐长", "Lengthening shadows", "日影漸長"],
    ["晚午时分", "Late afternoon", "晚午時分"],
    ["清醒时刻", "Back in focus", "清醒時刻"],
    ["光影斜照", "Light angling low", "光影斜照"],
    ["临近傍晚", "Close to evening", "臨近傍晚"],
    ["申时午后", "Late-afternoon hours", "申時午後"],
    ["午后暖阳斜", "Low warm rays", "午後暖陽斜"],
  ],
  dusk: [
    ["傍晚好", "Good evening", "傍晚好"],
    ["黄昏时分", "Dusk hours", "黃昏時分"],
    ["酉时暮光", "Evening twilight", "酉時暮光"],
    ["日落时分", "Sunset", "日落時分"],
    ["下班点啦", "Clock-out hour", "下班點啦"],
    ["晚霞正好", "Sunset glow", "晚霞正好"],
    ["暮色四合", "Dusk settling in", "暮色四合"],
    ["华灯初上", "Streetlights coming on", "華燈初上"],
    ["夕阳西下", "The sun going down", "夕陽西下"],
    ["入夜之前", "Before nightfall", "入夜之前"],
    ["暮色温柔", "Gentle dusk", "暮色溫柔"],
    ["归家时分", "Homeward hour", "歸家時分"],
    ["落日余晖", "Afterglow", "落日餘暉"],
    ["晚风渐起", "Evening breeze rising", "晚風漸起"],
    ["饭点到了", "Dinner time", "飯點到了"],
    ["暮色初合", "Twilight gathering", "暮色初合"],
    ["黄昏光影", "Twilight hues", "黃昏光影"],
    ["灯火渐亮", "Lights flicking on", "燈火漸亮"],
    ["一天将尽", "Day winding down", "一天將盡"],
    ["夕阳正暖", "Warm setting sun", "夕陽正暖"],
    ["酉时傍晚", "Early evening", "酉時傍晚"],
    ["暮色降临", "Dusk has arrived", "暮色降臨"],
  ],
  evening: [
    ["晚上好", "Good evening", "晚上好"],
    ["入夜好", "Evening", "入夜好"],
    ["戌时灯火", "Lamps lit for the night", "戌時燈火"],
    ["夜幕降临", "Nightfall", "夜幕降臨"],
    ["夜色温柔", "Soft night", "夜色溫柔"],
    ["万家灯火", "A city of lights", "萬家燈火"],
    ["月下时光", "Under the moon", "月下時光"],
    ["灯下时分", "Lamplight hours", "燈下時分"],
    ["晚间时光", "Evening hours", "晚間時光"],
    ["灯火可亲", "Warm lamp glow", "燈火可親"],
    ["晚风徐徐", "Gentle night breeze", "晚風徐徐"],
    ["夜色渐浓", "Night deepening", "夜色漸濃"],
    ["星空初现", "Stars coming out", "星空初現"],
    ["亥时将近", "Close to hai hour", "亥時將近"],
    ["静谧夜晚", "A quiet evening", "靜謐夜晚"],
    ["暖灯之下", "Under warm lamplight", "暖燈之下"],
    ["夜阑灯暖", "Late lamplight warmth", "夜闌燈暖"],
    ["月光洒窗", "Moonlight on the sill", "月光灑窗"],
    ["饭后消食时", "After-dinner unwind", "飯後消食時"],
    ["黑夜温柔", "A gentle dark", "黑夜溫柔"],
    ["夜色正美", "Pretty night sky", "夜色正美"],
    ["灯影婆娑", "Soft lamp shadows", "燈影婆娑"],
  ],
  night: [
    ["夜深了", "Getting late", "夜深了"],
    ["亥时夜深", "Late hai hour", "亥時夜深"],
    ["快到零点", "Midnight approaching", "快到零點"],
    ["夜已深了", "It's gotten late", "夜已深了"],
    ["临睡之前", "Before bed", "臨睡之前"],
    ["子夜将近", "Near midnight", "子夜將近"],
    ["夜深人静", "Late and hushed", "夜深人靜"],
    ["夜色沉沉", "Heavy quiet night", "夜色沉沉"],
    ["熄灯时刻", "Lights-out time", "熄燈時刻"],
    ["该休息啦", "Time to wind down", "該休息啦"],
    ["灯暖夜静", "Warm lamp, quiet night", "燈暖夜靜"],
    ["晚夜深时", "Deep into late night", "晚夜深時"],
    ["入梦之前", "Before sleep calls", "入夢之前"],
    ["十一点后", "Past eleven", "十一點後"],
    ["夜阑人静", "Hushed late night", "夜闌人靜"],
    ["静谧深夜", "Still late night", "靜謐深夜"],
    ["临睡时光", "Wind-down hours", "臨睡時光"],
    ["今夜将尽", "Tonight nearly done", "今夜將盡"],
    ["深夜灯火", "Late-night lamplight", "深夜燈火"],
    ["收尾时分", "Wrapping up the night", "收尾時分"],
    ["睡前片刻", "A few minutes before sleep", "睡前片刻"],
    ["深夜安宁", "Peaceful late hour", "深夜安寧"],
  ],
};

const WEEKEND_PREFIXES: ReadonlyArray<GreetingPrefixRow> = [
  ["周末早安", "Weekend morning", "週末早安"],
  ["周末好", "Happy weekend", "週末好"],
  ["休息日好", "Day-off hello", "休息日好"],
  ["周末的时光", "Weekend hours", "週末的時光"],
  ["睡到自然醒", "Slept in well", "睡到自然醒"],
  ["不用赶闹钟", "No alarm today", "不用趕鬧鐘"],
  ["悠闲周末", "Easy weekend", "悠閒週末"],
  ["周末慢时光", "Slow weekend hours", "週末慢時光"],
  ["周末午后", "Weekend afternoon", "週末午後"],
  ["休息的日子", "A day to rest", "休息的日子"],
  ["自由的一天", "A free day", "自由的一天"],
  ["没有闹钟", "No alarm clock", "沒有鬧鐘"],
  ["慵懒周末", "Lazy weekend", "慵懶週末"],
  ["周末专属", "Weekend special", "週末專屬"],
  ["松弛的一天", "A laid-back day", "鬆弛的一天"],
  ["休息日慢享", "Slow day-off", "休息日慢享"],
  ["周末好心情", "Good weekend mood", "週末好心情"],
  ["放假好时光", "Holiday time", "放假好時光"],
  ["周末自在", "Weekend at ease", "週末自在"],
  ["偷闲好时光", "A little stolen leisure", "偷閒好時光"],
];

let lastPickedPrefix: string | null = null;

export const getTimeGreetingBucket = (
  now: Date = new Date(),
): TimeGreetingBucket => {
  const minuteOfDay = now.getHours() * 60 + now.getMinutes();
  let current: TimeGreetingBucket = BUCKET_RANGES[BUCKET_RANGES.length - 1].bucket;
  for (const entry of BUCKET_RANGES) {
    if (minuteOfDay >= entry.startMinute) {
      current = entry.bucket;
    } else {
      break;
    }
  }
  return current;
};

export const getTimeGreetingSlotKey = (now: Date = new Date()): string => {
  const dayOfWeek = now.getDay();
  const dayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${dayOfWeek}`;
  return `${dayKey}:${getTimeGreetingBucket(now)}`;
};

export const pickTimeGreetingPrefix = (
  locale: Locale,
  now: Date = new Date(),
): string => {
  const bucket = getTimeGreetingBucket(now);
  const pool = [...TIME_PREFIX_POOLS[bucket]];
  const dayOfWeek = now.getDay();
  if ((dayOfWeek === 0 || dayOfWeek === 6) && WEEKEND_EXTRA_BUCKETS.has(bucket)) {
    pool.push(...WEEKEND_PREFIXES);
  }

  const column = LOCALE_COLUMN[locale] ?? 0;
  let index = Math.floor(Math.random() * pool.length);
  if (
    pool.length > 1 &&
    lastPickedPrefix !== null &&
    pool[index][column] === lastPickedPrefix
  ) {
    index = (index + 1) % pool.length;
  }
  const prefix = pool[index][column];
  lastPickedPrefix = prefix;
  return prefix;
};
