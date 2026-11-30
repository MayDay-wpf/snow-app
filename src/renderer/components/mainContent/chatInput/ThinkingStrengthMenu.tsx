import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Check, ChevronLeft, Keyboard, Sparkles } from "lucide-react";
import { useI18n } from "../../../i18n";
import type { ThinkingOption } from "./types";
import {
  getThinkingGradient,
  getThinkingTint,
  thinkingTintRgb,
} from "./thinkingIcons";
import {
  buildLattice,
  clamp,
  createMotion,
  drawSparks,
  drawTrack,
  FX_PAD_X,
  FX_PAD_Y,
  mixRgb,
  positionOnTrack,
  spawnBurst,
  stepSpring,
  xFor,
  type Lattice,
  type PixelMotion,
  type Rgb,
} from "./thinkingPixelEngine";

type ThinkingStrengthMenuProps = {
  /** 菜单是否打开：关闭时自动退出自定义输入模式 */
  open: boolean;
  /** 当前选中的思考强度值；"" 表示继承 Profile（仅当提供 inheritLabel 时） */
  value: string;
  /** 当前请求方法对应的选项列表（THINKING_OPTIONS_BY_METHOD[requestMethod]） */
  options: ThinkingOption[];
  /** 渲染在选项列表顶部的"继承/默认"项文案（如"默认（Max）"）；不传则隐藏 */
  inheritLabel?: string | null;
  /** 菜单标题，默认"思考强度" */
  title?: string;
  /** 头部右侧小字（如请求方法），可选 */
  subtitle?: string;
  /** 是否显示返回按钮（聊天模型菜单的子视图场景） */
  showBack?: boolean;
  onBack?: () => void;
  /** 选中某值："" = 继承 Profile，或任意自定义字符串 */
  onSelect: (value: string) => void;
};

const ROLL_TIMING: KeyframeAnimationOptions = {
  duration: 260,
  easing: "cubic-bezier(.22,.9,.28,1)",
  fill: "both",
};

const FLASH_KEYFRAMES: Keyframe[] = [
  { opacity: 0.85, transform: "scale(.45)" },
  { opacity: 0, transform: "scale(1.08)" },
];

const POP_KEYFRAMES: Keyframe[] = [
  { transform: "scale(.84)" },
  { transform: "scale(1.22, 1.12)", offset: 0.42 },
  { transform: "scale(1)" },
];

const LABEL_POP_KEYFRAMES: Keyframe[] = [
  { transform: "scale(.78)", opacity: 0, filter: "blur(3px)" },
  {
    transform: "scale(1.14)",
    opacity: 1,
    filter: "blur(0) brightness(1.6)",
    offset: 0.45,
  },
  { transform: "scale(1)", opacity: 1, filter: "blur(0) brightness(1)" },
];

const rollInKeyframes = (direction: number): Keyframe[] => [
  {
    opacity: 0,
    transform: `rotateX(${-direction * 88}deg)`,
    filter: "blur(1.2px)",
    offset: 0,
  },
  { opacity: 1, filter: "blur(0)", offset: 0.55 },
  { opacity: 1, transform: "rotateX(0deg)", filter: "blur(0)", offset: 1 },
];

const rollOutKeyframes = (direction: number): Keyframe[] => [
  { opacity: 1, transform: "rotateX(0deg)", filter: "blur(0)", offset: 0 },
  { opacity: 0.35, offset: 0.45 },
  {
    opacity: 0,
    transform: `rotateX(${direction * 88}deg)`,
    filter: "blur(1.2px)",
    offset: 1,
  },
];

/**
 * 思考强度选择菜单（像素滑块 + 自定义值输入）。
 * 由聊天输入区的模型菜单（子视图）与定时任务"运行配置"表单共用：
 * - 聊天：showBack 返回模型菜单 root，选择后写入当前会话 runtime override；
 * - 运行配置：可传 inheritLabel 渲染"默认（继承 Profile）"项，"" 即继承语义。
 *
 * 滑块体验：点阵轨道随档位点亮尾迹，落档时弹簧吸附并在滑块处放出像素火花，
 * 火花数量与速度随档位递增；档位名像滚轮一样跟随切换，停手后点阵仍在缓缓流动。
 */
export function ThinkingStrengthMenu({
  open,
  value,
  options,
  inheritLabel,
  title,
  subtitle,
  showBack = false,
  onBack,
  onSelect,
}: ThinkingStrengthMenuProps): React.JSX.Element {
  const { t } = useI18n();
  const [isCustomMode, setIsCustomMode] = useState(false);
  const [customValue, setCustomValue] = useState("");
  const [liveIndex, setLiveIndex] = useState<number | null>(null);
  const reducedMotion = useReducedMotion();

  const maxIndex = Math.max(options.length - 1, 0);
  const committedIndex = options.findIndex((option) => option.value === value);
  const hasValue = committedIndex >= 0;
  const displayIndex = liveIndex ?? committedIndex;
  const progress =
    maxIndex > 0 && displayIndex >= 0 ? displayIndex / maxIndex : 0;

  // 当前值不在预设选项中（且非继承空值）→ 视为自定义值
  const isCustomValue = value !== "" && !hasValue;

  const trackRef = useRef<HTMLDivElement>(null);
  const dotsRef = useRef<HTMLCanvasElement>(null);
  const fxRef = useRef<HTMLCanvasElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const flashRef = useRef<HTMLDivElement>(null);
  const wheelRef = useRef<HTMLSpanElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);

  const motionRef = useRef<PixelMotion>(createMotion(committedIndex));
  const latticeRef = useRef<Lattice>({ width: 0, height: 0, dots: [] });
  const dotsCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const fxCtxRef = useRef<CanvasRenderingContext2D | null>(null);
  const sizeRef = useRef({ width: 0, height: 0 });
  const baseColorRef = useRef<Rgb>([156, 163, 175]);
  const rafRef = useRef<number | null>(null);
  const lastRef = useRef(0);

  const optionsRef = useRef(options);
  optionsRef.current = options;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  const valueRef = useRef(value);
  valueRef.current = value;

  // 菜单关闭时退出自定义思考强度输入
  useEffect(() => {
    if (!open) {
      setIsCustomMode(false);
    }
  }, [open]);

  /** 落档：粒子爆发 + 短暂闪光 + 档位名弹跳 */
  const fireBurst = useCallback(
    (thumbX: number, trackHeight: number, power: number, now: number): void => {
      if (reducedMotion) {
        return;
      }
      spawnBurst(
        motionRef.current,
        thumbX + FX_PAD_X,
        trackHeight / 2 + FX_PAD_Y,
        power,
        now,
      );

      flashRef.current?.animate(FLASH_KEYFRAMES, {
        duration: 240 + 120 * power,
        easing: "cubic-bezier(.1,.8,.3,1)",
      });
      knobRef.current?.animate(POP_KEYFRAMES, {
        duration: 480,
        easing: "cubic-bezier(.2,1.4,.4,1)",
      });
      const word = wheelRef.current?.lastElementChild;
      if (word instanceof HTMLElement) {
        word.style.transformOrigin = "left center";
        word.animate(LABEL_POP_KEYFRAMES, {
          duration: 520,
          easing: "cubic-bezier(.2,.8,.2,1)",
        });
      }
    },
    [reducedMotion],
  );

  /** 单帧：推进弹簧、移动滑块、重绘轨道与火花、检测落档 */
  const step = useCallback(
    (now: number, delta: number): boolean => {
      const motion = motionRef.current;
      const list = optionsRef.current;
      const last = Math.max(list.length - 1, 0);
      const { width, height } = sizeRef.current;

      if (!motion.dragging) {
        stepSpring(motion, delta, reducedMotion);
      }

      const position = clamp(motion.position, -0.2, last + 0.2);
      const ratio = last > 0 ? clamp(position / last, 0, 1) : 0;
      const thumbX = xFor(position, width, last);
      // 位置交给 CSS 与刻度同一套公式，避免 JS 宽度与布局不一致时错位
      if (trackRef.current) {
        trackRef.current.style.setProperty("--thinking-pos", ratio.toFixed(4));
      }

      const power = last > 0 ? clamp(position / last, 0, 1) : 0;
      const lit = motion.dragging || position > 0.02;
      const tint = thinkingTintRgb(power);

      const dotsContext = dotsCtxRef.current;
      if (dotsContext && latticeRef.current.dots.length > 0) {
        drawTrack(dotsContext, latticeRef.current, {
          thumbX,
          power,
          lit,
          now: now / 1000,
          reduced: reducedMotion,
          base: baseColorRef.current,
          burstAge: motion.burstAt >= 0 ? (now - motion.burstAt) / 1000 : -1,
          burstPower: motion.burstPower,
        });
      }

      const fxContext = fxCtxRef.current;
      const fxAlive = fxContext
        ? drawSparks(
            fxContext,
            width + FX_PAD_X * 2,
            height + FX_PAD_Y * 2,
            motion,
            tint,
            delta,
          )
        : false;

      // 落档检测：松手后停在某档附近即为落档，即便键盘连续切档也只爆最终一档
      if (!motion.dragging) {
        const nearest = clamp(Math.round(motion.position), 0, last);
        if (
          nearest !== motion.arrived &&
          Math.abs(motion.position - nearest) < 0.06
        ) {
          motion.arrived = nearest;
          fireBurst(thumbX, height, last > 0 ? nearest / last : 0, now);
        }
      }

      const settled =
        !motion.dragging &&
        motion.position === motion.target &&
        motion.velocity === 0;
      // 轨道静止时点阵仍在呼吸，只有菜单收起、减少动效或滑块不在场才停机
      const breathing = open && !reducedMotion && trackRef.current !== null;
      return breathing || !settled || fxAlive || motion.sparks.length > 0;
    },
    [fireBurst, open, reducedMotion],
  );

  const stepRef = useRef(step);
  stepRef.current = step;

  /** 启动动画循环（只在菜单收起或滑块离场后停机） */
  const kick = useCallback((): void => {
    if (rafRef.current !== null) {
      return;
    }
    // 开跑前重测一次尺寸，让尾迹与火花跟当前布局对齐（拖动中不再重复测量）
    // 用 clientWidth 而非 getBoundingClientRect：下拉入场动画带 scale，
    // 后者会量到缩放后的宽度，导致尾迹比滑块短一截
    const track = trackRef.current;
    if (track) {
      const width = track.clientWidth;
      if (width > 0) {
        const height = track.clientHeight || 18;
        sizeRef.current = { width, height };
        // 自定义输入模式往返后 canvas 会重建，绘制上下文需要跟着重新绑定
        if (dotsCtxRef.current?.canvas !== dotsRef.current) {
          dotsCtxRef.current = sizeCanvas(dotsRef.current, width, height);
          latticeRef.current = buildLattice(width, height);
          fxCtxRef.current = sizeCanvas(
            fxRef.current,
            width + FX_PAD_X * 2,
            height + FX_PAD_Y * 2,
          );
        }
      }
    }
    lastRef.current = performance.now();
    const tick = (now: number): void => {
      rafRef.current = null;
      const delta = Math.min(
        0.05,
        Math.max(0.001, (now - lastRef.current) / 1000),
      );
      lastRef.current = now;
      if (stepRef.current(now, delta)) {
        rafRef.current = window.requestAnimationFrame(tick);
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);
  }, []);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  // 外部值变化（含被受控父组件拒绝）时让滑块重新瞄准
  useEffect(() => {
    const motion = motionRef.current;
    const target = Math.max(committedIndex, 0);
    if (motion.dragging) {
      return;
    }
    motion.target = target;
    if (reducedMotion || motion.position !== target) {
      kick();
    }
  }, [committedIndex, reducedMotion, kick]);

  useEffect(() => {
    kick();
  }, [kick, reducedMotion, open]);

  /** 从主题变量读取点阵底色 */
  const readBaseColor = useCallback((): void => {
    const probe = probeRef.current;
    if (!probe) {
      return;
    }
    const style = window.getComputedStyle(probe);
    const muted = parseRgb(style.color);
    const background = parseRgb(style.backgroundColor);
    if (muted && background) {
      baseColorRef.current = mixRgb(background, muted, 0.42);
    }
  }, []);

  useLayoutEffect(() => {
    const track = trackRef.current;
    if (!track) {
      return;
    }
    readBaseColor();

    const resize = (): void => {
      // 同上：量布局尺寸，避开下拉入场动画的 scale
      const width = track.clientWidth;
      if (width <= 0) {
        return;
      }
      const height = track.clientHeight || 18;
      sizeRef.current = { width, height };
      dotsCtxRef.current = sizeCanvas(dotsRef.current, width, height);
      latticeRef.current = buildLattice(width, height);
      fxCtxRef.current = sizeCanvas(
        fxRef.current,
        width + FX_PAD_X * 2,
        height + FX_PAD_Y * 2,
      );
      // 首帧前先把滑块摆到位，避免从 0 处跳一下
      const motion = motionRef.current;
      const last = Math.max(optionsRef.current.length - 1, 0);
      track.style.setProperty(
        "--thinking-pos",
        (last > 0 ? clamp(motion.position, 0, last) / last : 0).toFixed(4),
      );
      kick();
    };

    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(track);
    return () => observer.disconnect();
  }, [kick, readBaseColor]);

  const handleOpenCustom = (): void => {
    setCustomValue(isCustomValue ? value : "");
    setIsCustomMode(true);
  };

  const handleConfirmCustom = (): void => {
    const nextValue = customValue.trim();
    if (!nextValue) {
      return;
    }
    onSelect(nextValue);
    setIsCustomMode(false);
  };

  const handleSelect = (
    event: React.MouseEvent<HTMLButtonElement>,
    nextValue: string,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    onSelect(nextValue);
  };

  const handleCustomKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement>,
  ): void => {
    if (event.key === "Enter") {
      if (event.nativeEvent.isComposing) {
        return;
      }
      event.preventDefault();
      handleConfirmCustom();
    } else if (event.key === "Escape") {
      // 退出自定义输入即消费掉 ESC，避免继续冒泡到外层弹窗。
      event.stopPropagation();
      setIsCustomMode(false);
    }
  };

  const commitIndex = (index: number): void => {
    const option = options[index];
    if (!option) {
      return;
    }
    // 立即瞄准，等 props 回流时弹簧已经在路上
    motionRef.current.target = index;
    if (option.value !== valueRef.current) {
      onSelectRef.current(option.value);
    }
    kick();
  };

  const handlePointerDown = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    if (maxIndex <= 0 || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const track = event.currentTarget;
    track.setPointerCapture(event.pointerId);
    track.focus({ preventScroll: true });
    const motion = motionRef.current;
    const position = positionOnTrack(track, event.clientX, maxIndex);
    motion.dragging = true;
    motion.position = position;
    motion.target = position;
    motion.velocity = 0;
    setLiveIndex(clamp(Math.round(position), 0, maxIndex));
    kick();
  };

  const handlePointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const motion = motionRef.current;
    if (!motion.dragging) {
      return;
    }
    const position = positionOnTrack(
      event.currentTarget,
      event.clientX,
      maxIndex,
    );
    motion.position = position;
    motion.target = position;
    motion.velocity = 0;
    const nearest = clamp(Math.round(position), 0, maxIndex);
    setLiveIndex((previous) => (previous === nearest ? previous : nearest));
    kick();
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>): void => {
    const motion = motionRef.current;
    if (!motion.dragging) {
      return;
    }
    motion.dragging = false;
    const track = event.currentTarget;
    if (track.hasPointerCapture(event.pointerId)) {
      track.releasePointerCapture(event.pointerId);
    }
    const index = clamp(Math.round(motion.position), 0, maxIndex);
    motion.target = index;
    setLiveIndex(null);
    commitIndex(index);
  };

  const handlePointerCancel = (
    event: React.PointerEvent<HTMLDivElement>,
  ): void => {
    const motion = motionRef.current;
    if (!motion.dragging) {
      return;
    }
    motion.dragging = false;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    motion.target = Math.max(committedIndex, 0);
    setLiveIndex(null);
    kick();
  };

  const handleSliderKeyDown = (
    event: React.KeyboardEvent<HTMLDivElement>,
  ): void => {
    if (maxIndex <= 0) {
      return;
    }
    const base = committedIndex >= 0 ? committedIndex : 0;
    let next: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      next = Math.max(base - 1, 0);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      next = committedIndex < 0 ? 0 : Math.min(base + 1, maxIndex);
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = maxIndex;
    }
    if (next === null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    commitIndex(next);
  };

  if (isCustomMode) {
    return (
      <>
        <div className="model-menu-header">
          {showBack && (
            <button
              aria-label={t("common.back")}
              className="model-menu-back"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                onBack?.();
              }}
              type="button"
            >
              <ChevronLeft size={14} />
            </button>
          )}
          <span>{t("chat.customThinkingStrength")}</span>
        </div>
        <div className="model-manual-input thinking-custom-input">
          <input
            autoFocus
            value={customValue}
            onChange={(event) => setCustomValue(event.target.value)}
            onKeyDown={handleCustomKeyDown}
            placeholder={t("chat.customThinkingPlaceholder")}
            className="model-manual-field thinking-custom-field"
            maxLength={64}
          />
          <div className="model-manual-actions thinking-custom-actions">
            <button
              className="model-manual-btn thinking-custom-btn secondary"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setIsCustomMode(false);
              }}
              type="button"
            >
              {t("common.cancel")}
            </button>
            <button
              className="model-manual-btn thinking-custom-btn primary"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                handleConfirmCustom();
              }}
              disabled={!customValue.trim()}
              type="button"
            >
              {t("common.confirm")}
            </button>
          </div>
        </div>
      </>
    );
  }

  const ActiveIcon =
    displayIndex >= 0
      ? options[displayIndex].icon
      : isCustomValue
        ? Keyboard
        : Sparkles;
  const activeLabel =
    displayIndex >= 0
      ? options[displayIndex].label
      : isCustomValue
        ? value
        : (inheritLabel ?? "");
  const isTopLevel = displayIndex >= 0 && displayIndex === options.length - 1;
  const activeTint =
    displayIndex >= 0
      ? getThinkingTint(options, options[displayIndex].value)
      : null;
  const activeGradient =
    displayIndex >= 0
      ? getThinkingGradient(options, options[displayIndex].value, isTopLevel)
      : null;
  const positionOf = (index: number): number =>
    maxIndex > 0 ? index / maxIndex : 0;
  const sliderStyle = {
    "--thinking-p": progress,
  } as React.CSSProperties;

  return (
    <>
      <div className="model-menu-header">
        {showBack && (
          <button
            aria-label={t("common.back")}
            className="model-menu-back"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onBack?.();
            }}
            type="button"
          >
            <ChevronLeft size={14} />
          </button>
        )}
        <span>{title ?? t("chat.thinkingStrength")}</span>
        {subtitle && <small>{subtitle}</small>}
      </div>
      {inheritLabel && (
        <div className="model-dropdown-list thinking-slider-inherit">
          <button
            className={`model-dropdown-item ${value === "" ? "active" : ""}`}
            onClick={(event) => handleSelect(event, "")}
            type="button"
          >
            <span className="model-dropdown-item-name with-icon">
              <Sparkles size={14} className="thinking-option-icon" />
              <span>{inheritLabel}</span>
            </span>
            {value === "" && (
              <Check size={14} className="model-dropdown-check" />
            )}
          </button>
        </div>
      )}
      <div className="thinking-slider-panel">
        <span
          ref={probeRef}
          className="thinking-slider-probe"
          aria-hidden="true"
        />
        <div
          className={`thinking-slider-summary ${isTopLevel ? "is-top" : ""}`}
        >
          <ActiveIcon
            size={18}
            className="thinking-slider-summary-icon"
            style={activeTint ? { color: activeTint } : undefined}
          />
          <RollingLabel
            ref={wheelRef}
            text={activeLabel}
            index={displayIndex}
            gradient={activeGradient}
            reducedMotion={reducedMotion}
          />
        </div>
        <div
          ref={trackRef}
          aria-label={title ?? t("chat.thinkingStrength")}
          aria-valuemax={maxIndex}
          aria-valuemin={0}
          aria-valuenow={Math.max(displayIndex, 0)}
          aria-valuetext={activeLabel}
          className={`thinking-slider ${
            liveIndex !== null ? "is-dragging" : ""
          } ${hasValue ? "has-value" : ""}`}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={handleSliderKeyDown}
          onPointerCancel={handlePointerCancel}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          role="slider"
          style={sliderStyle}
          tabIndex={0}
        >
          <canvas
            ref={dotsRef}
            className="thinking-slider-dots"
            aria-hidden="true"
          />
          <div className="thinking-slider-ticks" aria-hidden="true">
            {options.map((option, index) => (
              <span
                key={option.value}
                className={`thinking-slider-tick ${
                  displayIndex >= 0 && index <= displayIndex ? "is-on" : ""
                }`}
                style={
                  {
                    "--thinking-tick": positionOf(index),
                  } as React.CSSProperties
                }
              />
            ))}
          </div>
          <canvas
            ref={fxRef}
            className="thinking-slider-fx"
            aria-hidden="true"
          />
          <div className="thinking-slider-thumb">
            <div ref={flashRef} className="thinking-slider-flash" />
            <div ref={knobRef} className="thinking-slider-knob" />
          </div>
        </div>
        <div className="thinking-slider-scale">
          {options.map((option, index) => {
            const OptionIcon = option.icon;
            return (
              <button
                key={option.value}
                aria-label={option.label}
                className={`thinking-slider-step ${
                  index === displayIndex ? "active" : ""
                }`}
                onClick={(event) => {
                  handleSelect(event, option.value);
                  motionRef.current.target = index;
                  kick();
                }}
                style={
                  {
                    "--thinking-tick": positionOf(index),
                    ...(index === displayIndex && activeTint
                      ? { color: activeTint }
                      : {}),
                  } as React.CSSProperties
                }
                title={option.label}
                type="button"
              >
                <OptionIcon size={13} />
              </button>
            );
          })}
        </div>
      </div>
      <div className="model-dropdown-footer">
        <button
          className={`model-dropdown-action ${isCustomValue ? "active" : ""}`}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            handleOpenCustom();
          }}
          type="button"
        >
          <Keyboard size={14} />
          <span>{t("chat.customThinking")}</span>
          {isCustomValue && (
            <Check size={14} className="model-dropdown-check" />
          )}
        </button>
      </div>
    </>
  );
}

/** 档位名滚轮：切换时旧名转出、新名转入，方向跟随档位升降 */
interface WordMotion {
  /** 1: 向更高级滚动；-1: 反向 */
  direction: number;
  animate: boolean;
}

interface WheelWord {
  key: number;
  text: string;
  gradient: string | null;
  enter: WordMotion;
  exit: WordMotion | null;
}

const STILL: WordMotion = { direction: 1, animate: false };

function RollingLabel({
  text,
  index,
  gradient,
  reducedMotion,
  ref,
}: {
  text: string;
  index: number;
  gradient: string | null;
  reducedMotion: boolean;
  ref?: React.Ref<HTMLSpanElement>;
}): React.JSX.Element {
  const [state, setState] = useState<{
    index: number;
    text: string;
    words: WheelWord[];
  }>(() => ({
    index,
    text,
    words: [{ key: 0, text, gradient, enter: STILL, exit: null }],
  }));

  // 渲染期间派生新词表，保证新名出现在同一帧里
  if (state.text !== text) {
    const current = state.words[state.words.length - 1];
    const change: WordMotion = {
      direction: index > state.index ? 1 : -1,
      animate: index !== state.index && !reducedMotion,
    };
    const next: WheelWord = {
      key: current.key + 1,
      text,
      gradient,
      enter: change,
      exit: null,
    };
    // 切换过快时最多保留新旧两个词，避免堆积
    const words = change.animate
      ? [...state.words.slice(-2, -1), { ...current, exit: change }, next]
      : [next];
    setState({ index, text, words });
  }

  const removeWord = useCallback((key: number) => {
    setState((previous) => ({
      ...previous,
      words: previous.words.filter((word) => word.key !== key),
    }));
  }, []);

  return (
    <span ref={ref} className="thinking-slider-wheel" aria-hidden="true">
      {state.words.map((word) => (
        <WheelWordView key={word.key} word={word} onExited={removeWord} />
      ))}
    </span>
  );
}

function WheelWordView({
  word,
  onExited,
}: {
  word: WheelWord;
  onExited: (key: number) => void;
}): React.JSX.Element {
  const node = useRef<HTMLSpanElement>(null);
  const { key, enter, exit, gradient } = word;

  useLayoutEffect(() => {
    const element = node.current;
    if (!element || !enter.animate || typeof element.animate !== "function") {
      return;
    }
    const animation = element.animate(
      rollInKeyframes(enter.direction),
      ROLL_TIMING,
    );
    return () => animation.cancel();
  }, [enter]);

  useLayoutEffect(() => {
    if (!exit) {
      return;
    }
    const element = node.current;
    if (!element || typeof element.animate !== "function") {
      onExited(key);
      return;
    }
    const animation = element.animate(rollOutKeyframes(exit.direction), {
      ...ROLL_TIMING,
      fill: "forwards",
    });
    animation.onfinish = () => onExited(key);
    return () => {
      animation.onfinish = null;
      animation.cancel();
    };
  }, [exit, key, onExited]);

  return (
    <span
      ref={node}
      className={`thinking-wheel-word${gradient ? " thinking-grad-text" : ""}`}
      style={gradient ? { backgroundImage: gradient } : undefined}
    >
      {word.text}
    </span>
  );
}

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () => window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );

  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = (): void => setReduced(query.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  return reduced;
}

function parseRgb(value: string): Rgb | null {
  const match = value.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** 按 DPR 设置画布实际像素，返回已缩放的 2D 上下文 */
function sizeCanvas(
  canvas: HTMLCanvasElement | null,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  if (!canvas) {
    return null;
  }
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const context = canvas.getContext("2d");
  if (!context) {
    return null;
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  return context;
}
