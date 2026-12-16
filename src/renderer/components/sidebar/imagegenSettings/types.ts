import type { AuxiliaryRequestOptions } from "../../../../shared/auxiliaryRequest";

/** 渠道协议类型：openai = OpenAI 兼容 Images API；gemini = Google Gemini Imagen；novelai = NovelAI 原生图片 API；
 *  comfyui = 本地 ComfyUI 原生直连（不需要 API key，也不需要任何桥接插件）。 */
export type ImageGenProvider = "openai" | "gemini" | "novelai" | "comfyui";

/** 生图执行模式：auto = Agent 自主判定；sync = 总是同步阻塞；async = 总是异步后台生成。 */
export type ImageGenExecutionMode = "auto" | "sync" | "async";

/** 单个模型参数的 Agent 暴露级别。 */
export type ImageGenAgentExposure = "basic" | "advanced" | "locked";

/**
 * 单个参数的 Agent 控制声明（ComfyUI 原生方案）。
 *
 * 结构必须保持为普通 JSON object（不是双重编码字符串）：后端直接读取
 * agentControls 生成工具参数说明，前端编辑时也按 object 往返。
 */
export type ImageGenAgentControl = {
  exposure?: ImageGenAgentExposure;
  min?: number;
  max?: number;
  step?: number;
  options?: string[];
  recommended?: string;
  description?: string;
};

/** 参数名 → 控制声明。 */
export type ImageGenAgentControls = Record<string, ImageGenAgentControl>;

/** 任务家族：当前仅支持图像生成。 */
export type ImageGenTaskFamily = "image";

/** 任务操作类型。 */
export type ImageGenTaskOperation =
  "t2i" | "i2i" | "upscale" | "edit" | "process";

/**
 * 模型的任务契约（ComfyUI 原生方案）。
 *
 * 与 agentControls 一样，磁盘里存结构化 JSON object；留空表示不声明。
 */
export type ImageGenTaskContract = {
  taskFamily?: ImageGenTaskFamily;
  operation?: ImageGenTaskOperation;
  inputs?: Record<string, { role: string; nodePath?: string }>;
  outputs?: { adapter: "image"; nodeIds?: string[] };
  /** 工作台编辑与 AI 写入是两个独立权限；hidden 仅控制展示。 */
  profile?: {
    label: string;
    revision: number;
    workflowHash: string;
    imageSyntax?: "none" | "angle" | "bracket";
    ui: Record<
      string,
      {
        editable?: boolean;
        label?: string;
        group?: string;
        widget?: string;
        hidden?: boolean;
        step?: number;
      }
    >;
    defaults?: Record<string, unknown>;
  };
};

/** 渠道内单个绘图模型的独立参数配置 */
export type ImageGenModelItem = {
  /** 唯一标识（例如 modelId 或生成 id） */
  id: string;
  /** 真实模型 ID（如 gpt-image-2.5-sunburst） */
  model: string;
  /** 别名/展示名（可选，如 "Sunburst 旗舰推理"） */
  name?: string;
  /** 默认尺寸（如 "2560x1440" 或 "16:9@2K"） */
  defaultSize?: string;
  /** 默认质量（如 "xhigh"） */
  defaultQuality?: string;
  /** 默认生成复杂度；留空时由服务商决定。 */
  defaultComplexity?: string;
  /** 模型输出格式；留空时使用渠道格式。 */
  defaultOutputFormat?: string;
  /** 该模型支持的比例列表（如 "1:1, 16:9, 9:16..."） */
  supportedRatios?: string;
  /** 该模型支持的分辨率列表（如 "1K, 2K, 4K"） */
  supportedResolutions?: string;
  /** 该模型支持的思考强度选项（如 "low, medium, high"） */
  supportedThinking?: string;
  /** 该模型支持的画质/质量选项列表（如 "low, medium, high, xhigh, max"） */
  supportedQualities?: string;
  /** 专属提示词说明/指引（注入给生图工具描述） */
  customPrompt?: string;
  /** 工作流后端的参数声明（JSON 字符串，注入工具描述让 Agent 看到能传什么） */
  paramsSchema?: string;
  /** 该模型对应的 ComfyUI 工作流（API 格式 JSON 或 .json 路径）；空则回退渠道级 */
  workflow?: string;
  /** 该模型的语义参数映射（JSON 对象文本）；空则回退渠道级 paramMap */
  paramMap?: string;
  /**
   * 参数级 Agent 控制声明（ComfyUI 原生方案；结构化 JSON object）。
   * 未设置或空对象时不落盘，避免给后端制造无意义的空声明。
   */
  agentControls?: ImageGenAgentControls;
  /**
   * 任务契约（ComfyUI 原生方案；结构化 JSON object）。
   * 未设置或空对象时不落盘。
   */
  taskContract?: ImageGenTaskContract;
  /** 是否启用（可选，默认 true） */
  enabled?: boolean;
};

/** 单个生图渠道（支持任意多个，每个渠道独立配置自己的端点/密钥/多模型）。 */
export type ImageGenChannelValue = {
  /** 渠道唯一 ID（前端生成；旧数据迁移时用协议名），供 provider 参数引用。 */
  id: string;
  /** 用户自定义显示名（留空时回退到协议名）。 */
  name: string;
  /** 协议类型（决定请求协议与默认端点）。 */
  provider: ImageGenProvider;
  /** 渠道启用开关（未启用时该渠道不可用）。 */
  enabled: boolean;
  /** 留空 = 使用服务商官方默认端点。 */
  baseUrl: string;
  apiKey: string;
  requestOptions?: AuxiliaryRequestOptions;
  /** 渠道专属网络代理 id；空字符串 = 跟随系统启用代理。 */
  proxyId: string;
  /** 默认主模型 ID；留空时若 models 非空取首个。 */
  model: string;
  defaultSize: string;
  defaultQuality: string;
  outputFormat: string;
  /** Gemini 联网搜索（Grounding with Google Search），仅 Gemini 生效。 */
  webSearch: boolean;
  /** 默认流式预览（生成过程实时显示中间图），工具参数 stream 可覆盖。 */
  defaultStream: boolean;
  /** 用户配置的模型支持的宽高比（例如 "1:1, 16:9, 9:16, 4:3, 3:4, 21:9" 等）。 */
  supportedRatios?: string;
  /** 用户配置的模型支持的分辨率档位（例如 "1K, 2K, 4K" 或 "1024x1024, 1792x1024" 等）。 */
  supportedResolutions?: string;
  /** 用户配置的模型支持的思考强度选项（例如 "low, medium, high" 或 "minimal, high" 等）。 */
  supportedThinking?: string;
  /** 用户配置的模型支持的画质选项（例如 "low, medium, high, xhigh, max" 等）。 */
  supportedQualities?: string;
  /** 用户自定义的渠道/模型能力说明与提示词模板（动态注入到 imagegen-generate 工具提示词中）。 */
  customPrompt?: string;
  /** 渠道专属执行模式（可选覆写全局设置：auto / sync / async）。 */
  executionMode?: ImageGenExecutionMode;
  /**
   * ComfyUI 工作流（API 格式 JSON 文本）。以 `.json` 结尾且该路径存在时按文件读取，
   * 否则按内联 JSON 解析。可通过「拉取工作流」从 ComfyUI 本地自动转换生成。
   */
  workflow?: string;
  /**
   * ComfyUI 语义名 → 工作流点号键的映射（JSON 对象文本，如
   * `{"prompt":"6.text","width":"5.width"}`）。为空时使用后端默认映射。
   * 「拉取工作流」会按连线结构自动推导，通常无需手改。
   */
  paramMap?: string;
  /**
   * 单工作流渠道的工作流契约（`WorkflowContract` JSON 文本）。
   *
   * 与模型项的 `paramsSchema` 同义：设置页在绑定/转换工作流后写入，
   * 绘图台据此判断这张图实际暴露了哪些输入（参考图槽位 / seed）。
   * 旧配置没有该字段时保持省略，绘图台回退到基线能力。
   */
  paramsSchema?: string;
  /**
   * 渠道内配置的多个绘图模型列表（每个模型有独立的尺寸/画质/思考强度/提示词配置）。
   */
  models?: ImageGenModelItem[];
};

/** 渠道预设模板，供前端配置时一键填入。 */
export type ImageGenTemplate = {
  id: string;
  name: string;
  provider: ImageGenProvider;
  baseUrl?: string;
  model: string;
  defaultSize?: string;
  defaultQuality?: string;
  supportedRatios?: string;
  supportedResolutions?: string;
  supportedThinking?: string;
  supportedQualities?: string;
  customPrompt?: string;
  /** 工作流后端的参数声明（JSON 字符串），带进模板生成的模型项。 */
  paramsSchema?: string;
  outputFormat?: string;
  webSearch?: boolean;
  defaultStream?: boolean;
  /** ComfyUI 预设附带的 API 格式工作流（可选）。 */
  workflow?: string;
  /** ComfyUI 预设附带的参数映射（可选）。 */
  paramMap?: string;
  description?: string;
};

/** 生图设置：任意多个独立渠道（数组顺序即优先级），可同时启用。 */
export type ImageGenSettingsValue = {
  channels: ImageGenChannelValue[];
  /**
   * 同一批次生图请求的最大并发数（1-8）。AI 一次请求多张图片时，
   * 最多同时发起该数量的生成请求，其余排队（完成一张补一张）。
   * 旧数据缺失该字段时回退默认值（4）。
   */
  maxConcurrentImages: number;
  /**
   * 生图请求超时（秒，60-3600）。单次生成/编辑请求（含流式）的最长
   * 等待时间，超时后请求被中断。复杂提示词或高分辨率（2K/4K）生成
   * 可能超过 3 分钟，默认 300 秒（5 分钟）；旧数据缺失时回退默认值。
   */
  timeoutSecs: number;
  /**
   * 生图执行模式：
   * - "auto": Agent 根据提示词、批次与依赖自主判断走同步还是异步（默认）；
   * - "sync": 强制同步等待全部图片生成完毕才继续会话；
   * - "async": 强制提交后台生成并立即释放主代理，出图后自动唤起。
   */
  executionMode: ImageGenExecutionMode;
};

/** 设置表单（与存储值同构）。 */
export type ImageGenSettingsForm = ImageGenSettingsValue;
