/**
 * 标准 5 字段 cron（分 时 日 月 周）解析、下一次触发时间计算与可视化表单互转。
 * 调度器运行在渲染进程，cron 一律按本机时区解释。
 */

/** 各字段 [最小, 最大]；周字段允许 7（等同周日）。 */
const FIELD_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

const FIELD_NAMES = ["minute", "hour", "day-of-month", "month", "day-of-week"];

/** 向前搜索下一次触发的上限（覆盖 2 月 29 日等低频表达式）。 */
const MAX_SEARCH_DAYS = 366 * 5;

export type ParsedCron = {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  /** 0 = 周日 … 6 = 周六。 */
  daysOfWeek: Set<number>;
  /** 日、周字段是否被限定（不以 `*` 开头）；两者同时限定时按标准 cron 取「或」。 */
  domRestricted: boolean;
  dowRestricted: boolean;
};

export type CronParseResult =
  | { ok: true; spec: ParsedCron }
  | { ok: false; error: string };

type ParsedField = { values: Set<number>; star: boolean };

/** 解析单个字段，失败时返回错误文案。 */
const parseField = (
  raw: string,
  index: number,
): ParsedField | string => {
  const [min, max] = FIELD_RANGES[index];
  const values = new Set<number>();
  for (const item of raw.split(",")) {
    const [rangePart = "", stepPart, ...rest] = item.split("/");
    if (rest.length > 0 || !rangePart) {
      return `invalid item "${item}"`;
    }
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart) || Number(stepPart) < 1) {
        return `invalid step in "${item}"`;
      }
      step = Number(stepPart);
    }
    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = min;
      end = max;
    } else if (rangePart.includes("-")) {
      const [rawStart, rawEnd] = rangePart.split("-");
      if (!/^\d+$/.test(rawStart) || !/^\d+$/.test(rawEnd)) {
        return `invalid range "${item}"`;
      }
      start = Number(rawStart);
      end = Number(rawEnd);
    } else {
      if (!/^\d+$/.test(rangePart)) {
        return `invalid value "${item}"`;
      }
      start = Number(rangePart);
      // "5/10"：从 5 开始按步长到字段最大值。
      end = stepPart !== undefined ? max : start;
    }
    if (start < min || end > max || start > end) {
      return `"${item}" is outside ${min}-${max}`;
    }
    for (let value = start; value <= end; value += step) {
      values.add(value);
    }
  }
  return { values, star: raw.startsWith("*") };
};

/** 解析 cron 表达式；语法错误时返回可直接展示的错误文案。 */
export const parseCron = (expression: string): CronParseResult => {
  const fields = expression.trim().split(/\s+/).filter(Boolean);
  if (fields.length !== 5) {
    return {
      ok: false,
      error: `expected 5 fields (${FIELD_NAMES.join(" ")}), got ${fields.length}`,
    };
  }
  const parsed: ParsedField[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const field = parseField(fields[index], index);
    if (typeof field === "string") {
      return { ok: false, error: `${FIELD_NAMES[index]}: ${field}` };
    }
    parsed.push(field);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parsed;
  return {
    ok: true,
    spec: {
      minutes: minutes.values,
      hours: hours.values,
      daysOfMonth: daysOfMonth.values,
      months: months.values,
      daysOfWeek: new Set([...daysOfWeek.values].map((value) => value % 7)),
      domRestricted: !daysOfMonth.star,
      dowRestricted: !daysOfWeek.star,
    },
  };
};

const matchesDay = (spec: ParsedCron, date: Date): boolean => {
  const dom = spec.daysOfMonth.has(date.getDate());
  const dow = spec.daysOfWeek.has(date.getDay());
  return spec.domRestricted && spec.dowRestricted ? dom || dow : dom && dow;
};

/** afterMs 之后的下一次触发时间；5 年内不会触发时返回 null。 */
export const nextCronRunMs = (
  spec: ParsedCron,
  afterMs: number,
): number | null => {
  const base = new Date(afterMs);
  base.setSeconds(0, 0);
  const cursor = new Date(base.getTime() + 60_000);
  const limit = base.getTime() + MAX_SEARCH_DAYS * 86_400_000;
  while (cursor.getTime() <= limit) {
    if (!spec.months.has(cursor.getMonth() + 1)) {
      cursor.setTime(
        new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1).getTime(),
      );
      continue;
    }
    if (!matchesDay(spec, cursor)) {
      cursor.setTime(
        new Date(
          cursor.getFullYear(),
          cursor.getMonth(),
          cursor.getDate() + 1,
        ).getTime(),
      );
      continue;
    }
    if (!spec.hours.has(cursor.getHours())) {
      cursor.setTime(
        new Date(
          cursor.getFullYear(),
          cursor.getMonth(),
          cursor.getDate(),
          cursor.getHours() + 1,
        ).getTime(),
      );
      continue;
    }
    if (!spec.minutes.has(cursor.getMinutes())) {
      cursor.setTime(cursor.getTime() + 60_000);
      continue;
    }
    return cursor.getTime();
  }
  return null;
};

/** 从 fromMs 起连续计算 count 次触发时间（表单预览用）。 */
export const upcomingCronRuns = (
  spec: ParsedCron,
  fromMs: number,
  count: number,
): number[] => {
  const runs: number[] = [];
  let cursor = fromMs;
  for (let index = 0; index < count; index += 1) {
    const next = nextCronRunMs(spec, cursor);
    if (next === null) break;
    runs.push(next);
    cursor = next;
  }
  return runs;
};

/** 可视化表单状态：与 cron 表达式双向对应。 */
export type CronForm =
  | { kind: "minutes"; every: number }
  | { kind: "hours"; every: number; minute: number }
  | { kind: "day"; hour: number; minute: number }
  | { kind: "week"; weekdays: number[]; hour: number; minute: number }
  | { kind: "month"; day: number; hour: number; minute: number }
  | { kind: "custom"; expression: string };

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.trunc(Number.isFinite(value) ? value : min)));

/** 可视化表单 → cron 表达式（参数越界时夹取到合法范围）。 */
export const cronFromForm = (form: CronForm): string => {
  switch (form.kind) {
    case "minutes":
      return `*/${clampInt(form.every, 1, 59)} * * * *`;
    case "hours":
      return `${clampInt(form.minute, 0, 59)} */${clampInt(form.every, 1, 23)} * * *`;
    case "day":
      return `${clampInt(form.minute, 0, 59)} ${clampInt(form.hour, 0, 23)} * * *`;
    case "week": {
      const days = [
        ...new Set(form.weekdays.map((day) => ((day % 7) + 7) % 7)),
      ].sort((a, b) => a - b);
      return `${clampInt(form.minute, 0, 59)} ${clampInt(form.hour, 0, 23)} * * ${
        days.length > 0 ? days.join(",") : "1"
      }`;
    }
    case "month":
      return `${clampInt(form.minute, 0, 59)} ${clampInt(form.hour, 0, 23)} ${clampInt(form.day, 1, 31)} * *`;
    case "custom":
      return form.expression.trim();
  }
};

/** 周字段（数字/范围/列表）→ 0-6 的星期集合；无法解析时返回 null。 */
const parseWeekdays = (field: string): number[] | null => {
  const values: number[] = [];
  for (const part of field.split(",")) {
    const range = /^(\d+)-(\d+)$/.exec(part);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start > end || end > 7) return null;
      for (let day = start; day <= end; day += 1) values.push(day % 7);
      continue;
    }
    if (!/^\d+$/.test(part)) return null;
    const day = Number(part);
    if (day > 7) return null;
    values.push(day % 7);
  }
  return [...new Set(values)].sort((a, b) => a - b);
};

/** cron 表达式 → 可视化表单；结构不匹配预设时回退到 custom。 */
export const formFromCron = (expression: string): CronForm => {
  const custom: CronForm = { kind: "custom", expression: expression.trim() };
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return custom;
  const [minuteField, hourField, dayField, monthField, weekField] = fields;
  if (monthField !== "*") return custom;

  const minuteStep = /^\*\/(\d+)$/.exec(minuteField);
  if (minuteStep) {
    const every = Number(minuteStep[1]);
    if (
      hourField === "*" &&
      dayField === "*" &&
      weekField === "*" &&
      every >= 1 &&
      every <= 59
    ) {
      return { kind: "minutes", every };
    }
    return custom;
  }
  if (!/^\d+$/.test(minuteField) || Number(minuteField) > 59) return custom;
  const minute = Number(minuteField);

  const hourStep = /^\*\/(\d+)$/.exec(hourField);
  if (hourStep) {
    const every = Number(hourStep[1]);
    if (dayField !== "*" || weekField !== "*" || every < 1 || every > 23) {
      return custom;
    }
    return { kind: "hours", every, minute };
  }
  if (!/^\d+$/.test(hourField) || Number(hourField) > 23) return custom;
  const hour = Number(hourField);

  if (dayField === "*" && weekField === "*") {
    return { kind: "day", hour, minute };
  }
  if (dayField === "*") {
    const weekdays = parseWeekdays(weekField);
    return weekdays
      ? { kind: "week", weekdays, hour, minute }
      : custom;
  }
  if (weekField === "*" && /^\d+$/.test(dayField)) {
    const day = Number(dayField);
    if (day >= 1 && day <= 31) return { kind: "month", day, hour, minute };
  }
  return custom;
};
