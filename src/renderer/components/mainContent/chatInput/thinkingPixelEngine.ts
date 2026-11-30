/**
 * 思考强度像素滑块引擎：弹簧运动、点阵轨道绘制与落档粒子爆发。
 * 纯计算/绘制，不含 React，供 ThinkingStrengthMenu 的动画循环调用。
 */

import { thinkingTintRgb } from "./thinkingIcons";

export type Rgb = [number, number, number];

/** 滑块直径，与 CSS --thinking-knob 一致 */
export const KNOB_SIZE = 18;
/** 滑块圆心到轨道两端的留白 */
export const TRACK_PAD = KNOB_SIZE / 2;
/** 特效画布相对轨道向四周外扩的像素，决定粒子可飞出的范围 */
export const FX_PAD_X = 16;
export const FX_PAD_Y = 16;

const DOT_PITCH = 3.5;
const DOT_SIZE = 1.4;
/** 沿轨道向左飞的火花占比，其余向四周溅开 */
const SPARK_LEFT_RATIO = 0.84;

export interface LatticeDot {
  x: number;
  y: number;
  /** 随机阈值：局部密度高于它才点亮，形成疏松的点阵质感 */
  density: number;
  phase: number;
  speed: number;
}

export interface Lattice {
  width: number;
  height: number;
  dots: LatticeDot[];
}

export interface Spark {
  x: number;
  y: number;
  vx: number;
  vy: number;
  age: number;
  life: number;
  size: number;
  /** 0 = 档位色，1 = 高光白 */
  white: number;
}

export interface PixelMotion {
  /** 滑块在档位轴上的位置，单位是档位（可短暂越界） */
  position: number;
  velocity: number;
  /** 弹簧瞄准的档位 */
  target: number;
  dragging: boolean;
  /** 最近一次已落定的档位，用于避免重复爆发 */
  arrived: number;
  sparks: Spark[];
  /** 最近一次爆发的时间戳（ms），-1 表示从未爆发 */
  burstAt: number;
  burstPower: number;
  /** 特效画布上是否还留着上一帧的痕迹 */
  fxDirty: boolean;
}

export function createMotion(index: number): PixelMotion {
  const start = Math.max(0, index);
  return {
    position: start,
    velocity: 0,
    target: start,
    dragging: false,
    arrived: start,
    sparks: [],
    burstAt: -1,
    burstPower: 0,
    fxDirty: false,
  };
}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function mixRgb(a: Rgb, b: Rgb, t: number): Rgb {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** 欠阻尼弹簧：快速吸附，落位时带一次轻微过冲 */
export function stepSpring(
  motion: PixelMotion,
  delta: number,
  reduced: boolean,
): void {
  if (reduced) {
    motion.position = motion.target;
    motion.velocity = 0;
    return;
  }
  const stiffness = 420;
  const damping = 2 * Math.sqrt(stiffness) * 0.62;
  let remaining = Math.min(delta, 1 / 24);
  while (remaining > 0) {
    const step = Math.min(remaining, 1 / 240);
    const accel =
      -stiffness * (motion.position - motion.target) -
      damping * motion.velocity;
    motion.velocity += accel * step;
    motion.position += motion.velocity * step;
    remaining -= step;
  }
  if (
    Math.abs(motion.position - motion.target) < 0.0006 &&
    Math.abs(motion.velocity) < 0.004
  ) {
    motion.position = motion.target;
    motion.velocity = 0;
  }
}

/** 滑块圆心在轨道内的横坐标 */
export function xFor(position: number, width: number, last: number): number {
  if (last <= 0) {
    return width / 2;
  }
  const usable = Math.max(0, width - TRACK_PAD * 2);
  return TRACK_PAD + (clamp(position, 0, last) / last) * usable;
}

/** 指针横坐标换算成档位轴上的浮点位置 */
export function positionOnTrack(
  track: HTMLElement,
  clientX: number,
  last: number,
): number {
  const rect = track.getBoundingClientRect();
  const usable = rect.width - TRACK_PAD * 2;
  if (usable <= 0 || last <= 0) {
    return 0;
  }
  return clamp((clientX - rect.left - TRACK_PAD) / usable, 0, 1) * last;
}

/** 铺满轨道的点阵（确定性随机，避免重排时闪烁） */
export function buildLattice(width: number, height: number): Lattice {
  const columns = Math.max(1, Math.floor((width - 4) / DOT_PITCH));
  const rows = Math.max(1, Math.floor((height - 4) / DOT_PITCH));
  const left = (width - (columns - 1) * DOT_PITCH) / 2;
  const top = (height - (rows - 1) * DOT_PITCH) / 2;
  const dots: LatticeDot[] = [];
  for (let column = 0; column < columns; column += 1) {
    for (let row = 0; row < rows; row += 1) {
      const seed = column * 37 + row * 11 + 1;
      dots.push({
        x: left + column * DOT_PITCH,
        y: top + row * DOT_PITCH,
        density: hash(seed),
        phase: hash(seed + 0.37) * Math.PI * 2,
        speed: 2.2 + hash(seed + 0.71) * 4.6,
      });
    }
  }
  return { width, height, dots };
}

function hash(value: number): number {
  const x = Math.sin(value * 127.1 + 311.7) * 43758.5453;
  return x - Math.floor(x);
}

interface TrackOptions {
  thumbX: number;
  /** 0..1，当前档位在整条轨道上的比例，决定尾迹亮度与流速 */
  power: number;
  /** 是否有已选档位（继承/自定义时轨道保持暗态） */
  lit: boolean;
  /** 秒 */
  now: number;
  reduced: boolean;
  /** 未点亮点的颜色 */
  base: Rgb;
  /** 距最近一次爆发的秒数，-1 表示无 */
  burstAge: number;
  burstPower: number;
}

/** 绘制点阵轨道与已选区间尾迹 */
export function drawTrack(
  context: CanvasRenderingContext2D,
  lattice: Lattice,
  options: TrackOptions,
): void {
  const { width, height, dots } = lattice;
  context.clearRect(0, 0, width, height);
  if (dots.length === 0) {
    return;
  }

  // 裁成胶囊，尾迹底色才不会画出圆角
  context.save();
  context.beginPath();
  context.roundRect(0, 0, width, height, height / 2);
  context.clip();

  context.fillStyle = `rgb(${options.base[0]},${options.base[1]},${options.base[2]})`;
  if (options.reduced) {
    context.globalAlpha = 0.38;
    context.beginPath();
    for (const dot of dots) {
      context.rect(
        dot.x - DOT_SIZE / 2,
        dot.y - DOT_SIZE / 2,
        DOT_SIZE,
        DOT_SIZE,
      );
    }
    context.fill();
  } else {
    // 暗点阵也在轻轻流动：两道错开的横波缓慢掠过，静止时轨道不是一幅死画
    for (const dot of dots) {
      const wave =
        Math.sin(options.now * 1.6 + dot.x * 0.085 + dot.y * 0.21) * 0.62 +
        Math.sin(options.now * 0.83 - dot.x * 0.043 + 1.7) * 0.38;
      context.globalAlpha = 0.38 + 0.09 * wave;
      context.fillRect(
        dot.x - DOT_SIZE / 2,
        dot.y - DOT_SIZE / 2,
        DOT_SIZE,
        DOT_SIZE,
      );
    }
  }
  context.globalAlpha = 1;

  const reach = Math.min(options.thumbX, width);
  if (!options.lit || reach < 1) {
    context.restore();
    return;
  }

  const span = Math.max(reach, 1);
  const pulses = options.reduced
    ? null
    : [(options.now * 0.52) % 1.35, (options.now * 0.52 + 0.64) % 1.35];
  const pulseStrength = 0.4 + 0.6 * options.power;
  const burstGlow =
    options.burstAge >= 0 && options.burstAge < 1.2
      ? Math.exp(-options.burstAge / 0.26) * (0.4 + 0.6 * options.burstPower)
      : 0;
  const gain = 0.62 + 0.38 * options.power;

  // 已选区间的彩带底：从滑块向左渐弱，让"点亮到哪里"一眼可见
  const headRatio = clamp(reach / width, 0, 1);
  const tailTint = thinkingTintRgb(0);
  const midTint = thinkingTintRgb(headRatio * 0.5);
  const headTint = thinkingTintRgb(headRatio);
  const glowAlpha = clamp(
    0.26 + 0.26 * options.power + burstGlow * 0.4,
    0,
    0.78,
  );
  const bloom = context.createLinearGradient(0, 0, span, 0);
  bloom.addColorStop(
    0,
    `rgba(${tailTint[0]},${tailTint[1]},${tailTint[2]},${glowAlpha * 0.3})`,
  );
  bloom.addColorStop(
    0.5,
    `rgba(${midTint[0]},${midTint[1]},${midTint[2]},${glowAlpha * 0.7})`,
  );
  bloom.addColorStop(
    1,
    `rgba(${headTint[0]},${headTint[1]},${headTint[2]},${glowAlpha})`,
  );
  context.fillStyle = bloom;
  context.fillRect(0, 0, span, height);

  for (const dot of dots) {
    if (dot.x > reach) {
      continue;
    }
    // n: 0 = 滑块处，1 = 尾迹最左端
    const n = (reach - dot.x) / span;

    let pulse = 0;
    if (pulses) {
      for (const point of pulses) {
        const distance = n - point;
        pulse += Math.exp(-(distance * distance) / (2 * 0.05 * 0.05));
      }
      pulse = Math.min(1, pulse) * pulseStrength * (1 - n * 0.4);
    }

    const density =
      gain * (1 - 0.38 * Math.pow(n, 0.85)) + pulse * 0.26 + burstGlow * 0.6;
    if (dot.density > density) {
      continue;
    }

    let alpha = (0.92 - 0.46 * n) * gain;
    let white = (1 - n) * (0.16 + 0.4 * options.power);
    alpha += pulse * 0.45 + burstGlow * 0.45;
    white += pulse * 0.45 + burstGlow * 0.35;
    if (!options.reduced) {
      alpha *= 0.78 + 0.22 * Math.sin(options.now * dot.speed + dot.phase);
    }
    // 紧贴滑块边缘的几个点渐显，让尾迹前端不出现硬边
    alpha *= Math.min(1, (reach - dot.x) / 4);
    alpha = clamp(alpha, 0, 1);
    if (alpha < 0.02) {
      continue;
    }

    const tint = thinkingTintRgb(dot.x / width);
    white = clamp(white, 0, 1);
    const red = tint[0] + (255 - tint[0]) * white;
    const green = tint[1] + (255 - tint[1]) * white;
    const blue = tint[2] + (255 - tint[2]) * white;
    context.globalAlpha = alpha;
    context.fillStyle = `rgb(${red | 0},${green | 0},${blue | 0})`;
    // 越靠近滑块的点略大，尾迹前段更实
    const size = DOT_SIZE + 0.4 + 0.5 * (1 - n) * gain;
    context.fillRect(dot.x - size / 2, dot.y - size / 2, size, size);
  }
  context.globalAlpha = 1;
  context.restore();
}

/** 落档爆发：火花数量、速度与寿命随档位递增，但始终贴着轨道飞，不糊满整个菜单 */
export function spawnBurst(
  motion: PixelMotion,
  originX: number,
  originY: number,
  power: number,
  now: number,
): void {
  const count = Math.round(12 + 80 * power);
  const speed = 0.6 + 0.6 * power;
  for (let i = 0; i < count; i += 1) {
    const along = i < count * SPARK_LEFT_RATIO;
    const angle = along
      ? Math.PI + (Math.random() - 0.5) * 1.1
      : Math.random() * Math.PI * 2;
    const magnitude =
      (along ? 65 + Math.random() * 210 : 30 + Math.random() * 80) * speed;
    motion.sparks.push({
      x: originX + (Math.random() - 0.5) * 5,
      y: originY + (Math.random() - 0.5) * 8,
      vx: Math.cos(angle) * magnitude,
      vy: Math.sin(angle) * magnitude * (along ? 0.34 : 1),
      age: 0,
      life: 0.3 + Math.random() * (0.28 + 0.22 * power),
      size: Math.random() < 0.3 ? 2.2 : 1.6,
      white: Math.random(),
    });
  }
  motion.sparks = motion.sparks.slice(-420);
  motion.burstAt = now;
  motion.burstPower = power;
}

/** 绘制像素火花，返回是否还有活动内容 */
export function drawSparks(
  context: CanvasRenderingContext2D,
  width: number,
  height: number,
  motion: PixelMotion,
  tint: Rgb,
  delta: number,
): boolean {
  if (motion.sparks.length === 0) {
    if (motion.fxDirty) {
      context.clearRect(0, 0, width, height);
      motion.fxDirty = false;
    }
    return false;
  }
  motion.fxDirty = true;
  context.clearRect(0, 0, width, height);

  const drag = Math.exp(-delta * 4);
  const alive: Spark[] = [];
  for (const spark of motion.sparks) {
    spark.age += delta;
    if (spark.age >= spark.life) {
      continue;
    }
    spark.vx *= drag;
    spark.vy *= drag;
    spark.x += spark.vx * delta;
    spark.y += spark.vy * delta;
    const life = 1 - spark.age / spark.life;
    const hot = Math.max(0, 1 - spark.age / 0.09);
    const white = Math.min(1, spark.white * 0.5 + hot);
    const red = tint[0] + (255 - tint[0]) * white;
    const green = tint[1] + (255 - tint[1]) * white;
    const blue = tint[2] + (255 - tint[2]) * white;
    // 贴近画布边缘时淡出，避免被硬裁断
    const margin = Math.min(
      spark.x,
      spark.y,
      width - spark.x,
      height - spark.y,
    );
    const edge = clamp(margin / 10, 0, 1);
    context.globalAlpha = Math.pow(life, 1.1) * edge;
    context.fillStyle = `rgb(${red | 0},${green | 0},${blue | 0})`;
    // 半像素对齐，保持像素颗粒感
    context.fillRect(
      Math.round(spark.x * 2) / 2,
      Math.round(spark.y * 2) / 2,
      spark.size,
      spark.size,
    );
    alive.push(spark);
  }
  context.globalAlpha = 1;
  motion.sparks = alive;
  return alive.length > 0;
}
