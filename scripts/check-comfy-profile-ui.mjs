/**
 * node scripts/check-comfy-profile-ui.mjs
 * 可用 COMFY_UI_BROWSER 指定本机 Chromium 系浏览器。仅启动一次性实例，
 * 不用开发服务器、应用入口或 preload；只在内存中加载组件，所有 IPC 均用合成数据。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import puppeteer from "puppeteer-core";

// 从已有的 electron-vite 依赖解析，兼容未提升 esbuild 的安装布局。
const { build } = createRequire(import.meta.resolve("electron-vite"))("esbuild");
const root = fileURLToPath(new URL("../", import.meta.url));
const env = process.env;
const executablePath =
  env.COMFY_UI_BROWSER ||
  [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
    .filter(Boolean)
    .flatMap((dir) =>
      [
        "Google/Chrome/Application/chrome.exe",
        "Microsoft/Edge/Application/msedge.exe",
      ].map((file) => join(dir, file)),
    )
    .find((file) => existsSync(file));
assert(
  executablePath && existsSync(executablePath),
  "请用 COMFY_UI_BROWSER 指定已安装的浏览器路径",
);

// 模拟父组件持有的表单和回调。预设应用后，用实际的契约派生函数驱动工作台。
const fixture = `
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { WorkflowProfileEditor } from './sidebar/imagegenSettings/WorkflowProfileEditor';
import { DrawingWorkflowFields } from './rightPanel/DrawingWorkflowFields';
import { DrawingHistorySection } from './rightPanel/DrawingHistorySection';
import { DrawingLayoutEditor } from './rightPanel/DrawingLayoutEditor';
import { parseComfyContract, deriveComfyWorkbenchControls, buildWorkflowParams } from './rightPanel/comfyContract';

const size = {width: 512, height: 384};
const workflow = 'offline.json';
const inputs = [
  ['prompt','6.text',{type:'string'}],
  ['amount', '7.amount', {type:'integer', minimum:0, maximum:10, default:4}],
  ['enabled', '7.enabled', {type:'boolean', default:true}],
  ['layout', '8.layout', {type:'object', 'x-layoutStructure':'moss'}],
].map(([name, path, schema]) => ({name, mapsTo:[path], valueType:schema.type,
  exposed:true, exposure:'advanced', schema}));
const graph = {
  workflowHash:'graph-A',
  candidates:inputs.map(i => ({path:i.mapsTo[0], nodeType:'Fixture', type:i.valueType})),
  outputNodes:[{id:'9', nodeType:'SaveImage'}],
  contractJson:JSON.stringify({inputs}),
};
const initial = {
  id:'original', model:'demo', name:'Original',
  paramMap:JSON.stringify({amount:'7.amount', enabled:'7.enabled'}),
  agentControls:{amount:{exposure:'advanced'}, enabled:{exposure:'advanced'}},
  taskContract:{taskFamily:'image', operation:'t2i', profile:{
    label:'Original', workflowHash:graph.workflowHash, revision:3,
    ui:{amount:{label:'Amount', widget:'slider'}, enabled:{label:'Enabled'}},
    defaults:{amount:2, enabled:true},
  }},
};
const log = window.probe = {graph, calls:[], profiles:[], layouts:[]};
window.snow = {
  async describeComfyuiWorkflow(file, endpoint, map, controls, task) {
    if (file !== workflow || endpoint !== 'offline') throw Error('Unexpected binding');
    log.calls.push({map, controls, task:task && JSON.parse(task)});
    if (log.hold) await new Promise(resolve => { log.release = resolve; });
    return JSON.stringify(graph);
  },
};
const contract = parseComfyContract(graph.contractJson);
function Fixture() {
  const [item, setItem] = useState(initial);
  const [values, setValues] = useState({});
  const [open, setOpen] = useState(false);
  const [layout, setLayout] = useState({items:[{label:'object',caption:'Old',box:[1,2,80,90]}]});
  const controls = deriveComfyWorkbenchControls(contract, item.taskContract);
  log.item = item;
  log.params = () => buildWorkflowParams(controls, values);
  return <>
    <WorkflowProfileEditor key={item.taskContract.profile.revision} item={item}
      models={[item, {model:'DEMO-2',id:'taken'}]} previous={item.taskContract.profile}
      workflow={workflow} endpoint="offline" paramMap={item.paramMap}
      disabled={false} changed={false} invalid={false}
      onApply={(next, copy, live) => {
        log.profiles.push(structuredClone({next, copy, hash:live.workflowHash}));
        if (!copy) setItem(next);
      }}/>
    <DrawingWorkflowFields controls={controls.scalars} values={values}
      onChange={(key, value) => setValues(v => ({...v, [key]:value}))}/>
    <button id="layout" onClick={() => setOpen(true)}>Layout</button>
    <DrawingLayoutEditor open={open} layout={layout} size={size} onClose={() => setOpen(false)}
      onApply={(next, canvas) => {
        log.layouts.push({next, canvas, result:buildWorkflowParams(controls, values,
          {layout:next, layoutSize:canvas})});
        setLayout(next);
        setOpen(false);
      }}/>
  </>;
}
import { ImageGenSettingsPanel } from './sidebar/ImageGenSettingsPanel';
const root=createRoot(document.getElementById('root'));
root.render(<Fixture/>);
// 第二阶段挂载真实面板，所有 IPC 仅使用合成数据，无真实 preload。
log.panel=()=>{
 const endpoint='http://offline.invalid';
 const channel={id:'local',provider:'comfyui',name:'Local',baseUrl:endpoint,model:'demo',defaultSize:'960x1440',models:[{...initial,workflow}]};
 const branches=[{id:'9',nodeType:'SaveImage'},{id:'10',nodeType:'SaveImage'}];
 const field=(name,path,type,editable=true,agent=true)=>({name,mapsTo:Array.isArray(path)?path:[path],valueType:type,workbenchEditable:editable,agentWritable:agent,exposure:agent?'advanced':'locked',exposed:agent,schema:{type}});
 const candidates=[{path:'1.brief',type:'string',nodeType:'TextEncodeQwenImageEditPlus'},...['4.steps','5.steps'].map(path=>({path,nodeType:'KSampler',type:'integer'})),{path:'4.image',type:'image',nodeType:'LoadImage'},{path:'7.meta',nodeType:'Fixture',type:'object'},{path:'7.points',nodeType:'Fixture',type:'array'}];
 log.saved=[];
 log.stagedCalls=[];
 window.snow={
 async getSystemSettingValue(){return JSON.stringify({channels:[channel]})},
 async setSystemSetting(_,code,raw){log.saved.push(JSON.parse(raw))},
 async checkComfyuiService(){return JSON.stringify({connected:true})},
 async listComfyuiWorkflows(){return JSON.stringify({canvas:['staged.json','Staged-2.json'],library:[{name:'staged-3.api.json',path:'staged-3.api.json'}]})},
 async convertComfyuiWorkflow(url,file){if(url!==endpoint||file!=='staged.json')throw Error('unexpected conversion');if(log.delay)await new Promise(resolve=>{log.resume=resolve});return JSON.stringify({savedName:file})},
 async describeComfyuiWorkflow(file,url,raw,policy,json){
 if(url!==endpoint)throw Error('Unexpected endpoint');
 if(file===workflow)return JSON.stringify({...graph,workflowHash:'graph-A'});
 if(file!=='staged.json')throw Error('Unexpected workflow '+file);
 const task=JSON.parse(json||'{}'),map=JSON.parse(raw||'{}'),controls=JSON.parse(policy||'{}');
 log.stagedCalls.push({map,controls,task});
 const other=task.outputs?.nodeIds?.includes('10');
 const available=other?[{path:'12.image',nodeType:'LoadImageOther',type:'image'}]:[...candidates];
 const inputs=other?[]:[field('image','4.image','image'),field('steps',map.steps||'4.steps','integer')];
 if(map.prompt&&!log.dropPrompt)inputs.push(field('prompt',map.prompt,'string'));
 if(map.refineSteps)inputs.push(field('refineSteps',map.refineSteps,'integer',task.profile?.ui?.refineSteps?.editable===true,false));
 if(other&&task.inputs?.image)inputs.push(field('image','12.image','image'));
 for(const key of ['sampler_name','scheduler']){
   if(controls[key]?.exposure==='advanced'){
     available.push({path:'4.'+key,nodeType:'KSampler',type:'string'});
     if(map[key]) inputs.push(field(key,map[key],'string'));
   }
 }
 if(map.meta)inputs.push({...field('meta',map.meta,'object',true,false),templateValue:{items:[{count:log.unsafe?1e18:5,flag:true}],empty:''},example:{truncated:true}});
 if(map.points)inputs.push({...field('points',map.points,'array',true,false),templateValue:[[1,2]]});
 for (const i of inputs) {
   const v=task.profile?.defaults?.[i.name];
   if(v!==undefined)Object.assign(i,{defaultSource:'preset',presetValue:v,effectiveDefault:v});
 }
 const executionPlan={activeNodeCount:other?3:7,totalNodeCount:11,outputNodeIds:other?['10']:['9']};
 return JSON.stringify({workflowHash:'staged-A',candidates:available,outputNodes:branches,executionPlan,contractJson:JSON.stringify({inputs})});
 }};
 root.render(<ImageGenSettingsPanel/>);
};

// 默认项 B 在中间，路由、内部 ID、工作流各不相同，C 有不可被覆盖的映射与契约。
log.bindingPanel = () => {
  const endpoint = 'http://offline.invalid';
  const models = ['A','B','C'].map((name,i) => ({
    id:'item-'+name, name, model:'route-'+name, workflow:name+'.json', enabled:true,
    paramMap:JSON.stringify({prompt:(i+1)+'.text'}),
    paramsSchema:JSON.stringify({inputs:[], marker:name}),
  }));
  const channel = {id:'offline', provider:'comfyui', name:'ABC', baseUrl:endpoint,
    model:models[1].model, models};
  const run = log.binding = {writes:0, preflights:0};
  window.snow = {
    async getSystemSettingValue(){ return JSON.stringify({channels:[channel]}); },
    async setSystemSetting(){ run.writes++; },
    async checkComfyuiService(){ return JSON.stringify({connected:true}); },
    async listComfyuiWorkflows(){ return JSON.stringify({canvas:['staged.json']}); },
    async describeComfyuiWorkflow(file){
      if (file === 'staged.json') run.preflights++;
      return JSON.stringify(graph);
    },
    async convertComfyuiWorkflow(url,file){
      if (url!==endpoint || file!=='staged.json' || run.release) throw Error('Unexpected conversion');
      return new Promise(resolve => {
        run.release = fail => {
          delete run.release;
          resolve(fail ? 'INVALID_OFFLINE_JSON' : JSON.stringify({
            savedName:file, contractJson:JSON.stringify({inputs:[], marker:'staged'}),
          }));
        };
      });
    },
  };
  root.render(<ImageGenSettingsPanel key="binding"/>);
};

const images = Array.from({length: 14}, (_, i) => ({
  id: String(i), relativePath: 'image/' + i + '.png', mimeType: 'image/png',
  prompt: 'sample-' + i, width: 512, height: 512, hasWorkflowSnapshot: i === 13,
}));
function History() {
  const [query, setQuery] = useState('');
  const [collapsed, setCollapsed] = useState(false);
  return <div className="ai-drawing-workbench" style={{width:900, height:1160}}>
    <div className="ai-drawing-body">
      <div id="controls" style={{flex:'none', height:250}}/>
      <div className="ai-drawing-section ai-drawing-canvas ai-drawing-canvas--compact"/>
      <DrawingHistorySection library={images} filteredLibrary={images.filter(i => i.prompt.includes(query))}
        historyCollapsed={collapsed} setHistoryCollapsed={setCollapsed}
        historyQuery={query} setHistoryQuery={setQuery} canUseAsReference={true}
        proxyForLibraryPath={path => path} formatTime={() => '12:00'}
        loadLibrary={async () => {log.refreshed = true}}
        readRun={async (id, action) => {log.run = [id, action]}}
        openLightbox={(items, index) => {log.opened = [items.length, index]}}
        renderLibraryImage={({alt, onClick}) => <img alt={alt} onClick={onClick}/>}/>
    </div>
  </div>;
}
log.history = key => root.render(<History key={key}/>);
`;

const { outputFiles } = await build({
  stdin: {
    contents: fixture,
    loader: "tsx",
    resolveDir: join(root, "src/renderer/components"),
  },
  bundle: true,
  write: false,
  outdir: root,
  platform: "browser",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  plugins: [
    {
      name: "fixture-locale",
      setup(b) {
        // 只改内存中的测试副本，不替换绑定、写回或按钮逻辑。DOM 只有
        // safeModelIndex 的投影，需额外观察提交后的原始下标和默认路由。
        b.onLoad(
          { filter: /[/\\]ImageGenSettingsPanel\.tsx$/ },
          async ({ path }) => {
            const source = await readFile(path, "utf8");
            const anchor = "const renderDraftPanel =";
            assert.equal(
              source.split(anchor).length,
              2,
              "设置面板观察点不唯一",
            );
            const observe = `
            useBindingProbe(() => {
              if (!window.probe.binding || !draft) return;
              window.probe.binding.state = {models:draft.models, model:draft.model,
                activeModelIndex, comfyBinding, pending:!!modelPendingDeletion};
              // UI 锁住删除时，仅注入生产 removeApp 的状态变更，保留在途 IPC。
              window.probe.binding.remove = id => {
                const result = removeApp(draft, id, safeModelIndex);
                if (!result) throw Error('Cannot remove ' + id);
                setDraft(result.channel);
                setActiveModelIndex(result.index);
              };
            });
          `;
            return {
              loader: "tsx",
              contents:
                `import {useLayoutEffect as useBindingProbe} from 'react';\n` +
                source.replace(anchor, observe + anchor),
            };
          },
        );
        b.onResolve({ filter: /\/i18n$/ }, () => ({
          path: "i18n",
          namespace: "fixture",
        }));
        b.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents: `const t=(key,options)=>key==='rightPanel.aiDrawing.history'?'历史图库':options?.defaultValue??key; export const tGlobal=t, getActiveLocale=()=> 'zh-CN', useI18n=()=>({locale:'zh-CN',t});`,
        }));
      },
    },
  ],
});

async function smoke(page) {
  const errors = [];
  page.setDefaultTimeout(5000);
  page.on("pageerror", (error) => errors.push(error.stack || String(error)));
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("request", (request) => {
    errors.push(`意外请求: ${request.url()}`);
    void request.abort();
  });
  await page.setRequestInterception(true);
  await page.setOfflineMode(true);
  await page.setContent(`<!doctype html><meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
    <div id="root"></div>`);
  // about:blank 不一定有安全上下文，只补齐复制预设用到的 UUID。
  await page.evaluate((id) => {
    let i = 0;
    crypto.randomUUID ??= () => id + String(++i);
  }, randomUUID());
  const styles = await readFile(join(root, "src/renderer/styles.css"), "utf8");
  await page.addStyleTag({
    content:
      styles +
      (await readFile(join(root, "src/renderer/themes/tokens.css"), "utf8")) +
      outputFiles.find((f) => f.path.endsWith(".css")).text +
      "\n* { animation: none !important; transition: none !important; }",
  });
  await page.addScriptTag({
    content: outputFiles.find((f) => f.path.endsWith(".js")).text,
  });

  const wait = (selector) => page.waitForSelector(selector, { visible: true });
  const closed = () =>
    page.waitForSelector('[role="dialog"]', { hidden: true });
  const value = (selector) => page.$eval(selector, (e) => e.value);
  const fill = async (selector, text) => {
    await page.click(selector);
    await page.keyboard.down("Control");
    await page.keyboard.press("a");
    await page.keyboard.up("Control");
    if (text) await page.keyboard.sendCharacter(text);
    else await page.keyboard.press("Backspace");
    assert.equal(await value(selector), text, selector);
  };
  const pass = (name) => {
    assert.deepEqual(errors, []);
    console.log("PASS", name);
  };
  const form = ".workflow-profile-form";
  const label = `${form} > .workflow-profile-grid:first-child input`;
  const apply = ".workflow-profile-modal .primary";
  const amount =
    '.workflow-profile-row:has(option[value="7.amount"]:checked) input[type=number][placeholder]';
  const enabled =
    '.workflow-profile-row:has(option[value="7.enabled"]:checked) label:has(+ .workflow-profile-check) select';
  async function openProfile(copy = false) {
    await page.click(
      `.workflow-profile-bar button:${copy ? "last" : "first"}-of-type`,
    );
    await wait(`${form}:enabled .workflow-profile-preview`);
  }
  try {
    await wait(".workflow-profile-bar");
    await openProfile();
    for (const selector of [
      ".workflow-profile-row",
      ".workflow-sampling",
      ".workflow-profile-preview",
    ]) {
      assert.notEqual(
        await page.$eval(selector, (el) => getComputedStyle(el).backgroundColor),
        "rgba(0, 0, 0, 0)",
        `${selector} 缺少主题背景`,
      );
    }
    await fill(label, "Discard");
    await page.keyboard.press("Escape");
    await closed();
    await openProfile();
    assert.equal(await value(label), "Original");
    assert.equal(await page.evaluate(() => probe.profiles.length), 0);
    pass("取消草稿不写回");

    await fill(label, "");
    await wait(`${apply}:disabled`);
    await fill(label, "Edited");
    await fill(amount, "0");
    await page.select(enabled, "false");
    await page.click(
      `${form} > .workflow-profile-line .workflow-profile-check input`,
    );
    await wait(`${apply}:enabled`);
    assert.deepEqual(await page.evaluate(() => probe.calls.at(-1).task), {
      outputs: { adapter: "image", nodeIds: ["9"] },
    });
    await page.click(apply);
    await closed();
    const edited = await page.evaluate(() => probe.profiles.at(-1));
    assert.equal(edited.copy, false);
    assert.equal(edited.next.id, "original");
    const profile = edited.next.taskContract.profile;
    assert.equal(profile.label, "Edited");
    assert.equal(profile.revision, 4);
    assert.deepEqual(profile.defaults, { amount: 0, enabled: false });
    assert.deepEqual(
      await page.evaluate(() => probe.calls.at(-1).task),
      edited.next.taskContract,
    );
    pass("预设编辑、输出范围复查、版本递增及 false/0 写回");

    await openProfile(true);
    assert.equal(await value(amount), "0");
    assert.equal(await value(enabled), "false");
    await fill(label, "Copy");
    await fill(amount, "");
    await page.select(enabled, "");
    await page.click(apply);
    await closed();
    const copy = await page.evaluate(() => probe.profiles.at(-1));
    assert.equal(copy.copy, true);
    assert.ok(copy.next.id && copy.next.id !== edited.next.id);
    assert.equal(copy.next.model, "demo-3");
    assert.equal(copy.next.workflow, "offline.json");
    assert.equal(copy.next.taskContract.profile.revision, 1);
    assert.equal(copy.next.taskContract.profile.label, "Copy");
    assert.equal(copy.next.taskContract.profile.defaults, undefined);
    assert.deepEqual(await page.evaluate(() => probe.item), edited.next);
    pass("复制避开已占路由、清空默认值、保留原预设");

    const number = 'input[aria-label="Amount"]:not([type=range])';
    const flag = 'select[aria-label="Enabled"]';
    const params = () => page.evaluate(() => probe.params());
    assert.equal(await value(number), "");
    assert.equal(await value(flag), "");
    assert.equal(await page.$eval(number, (e) => e.placeholder), "0");
    assert.match(
      await page.$eval(flag, (e) => e.selectedOptions[0].text),
      /false/,
    );
    assert.deepEqual(await params(), { params: {} });
    await fill(number, "0");
    await page.select(flag, "false");
    assert.deepEqual(await params(), { params: { amount: 0, enabled: false } });
    await fill(number, "11");
    await wait(`${number}[aria-invalid=true]`);
    assert.ok((await params()).error);
    await page.click(`.drawing-workflow-grid > div:has(${number}) button`);
    await page.select(flag, "");
    assert.deepEqual(await params(), { params: {} });
    pass("工作台继承、显式 false/0、越界提示与复位");

    const json = 'textarea[aria-label="layout json"]';
    const submit = ".ai-drawing-layout-footer .is-primary";
    const canvasTab = ".ai-drawing-layout-tabs button:first-child";
    const jsonTab = ".ai-drawing-layout-tabs button:last-child";
    async function openJson() {
      await page.click("#layout");
      await wait("[data-layout-box].is-selected");
      await page.click(jsonTab);
      await wait(json);
    }
    await openJson();
    const size = { width: 512, height: 384 };
    const item = { label: "object", caption: "New", box: [10, 20, 110, 120] };
    const next = { ...size, items: [item] };
    await fill(json, JSON.stringify(next));
    const cancel = ".ai-drawing-layout-footer-actions button:first-child";
    const focused = async (selector) => {
      assert.ok(
        await page.$eval(selector, (el) => document.activeElement === el),
        `焦点应在 ${selector}`,
      );
    };
    async function checkCycle(first, last) {
      await page.focus(last);
      await page.keyboard.press("Tab");
      await focused(first);
      await page.keyboard.down("Shift");
      await page.keyboard.press("Tab");
      await page.keyboard.up("Shift");
      await focused(last);
    }
    await checkCycle(canvasTab, submit);
    await page.click(submit);
    await closed();
    await focused("#layout");
    assert.deepEqual(await page.evaluate(() => probe.layouts), [
      { next, canvas: size, result: { params: { layout: next } } },
    ]);
    pass("JSON 不切回画布直接提交，回调与请求参数一致");

    await openJson();
    assert.deepEqual(JSON.parse(await value(json)), next);
    for (const bad of [
      "",
      '{"items":',
      JSON.stringify({ items: [{ ...item, box: [0, 0, 513, 80] }] }),
    ]) {
      await fill(json, bad);
      await wait(`${json}[aria-invalid=true]`);
      await wait(".ai-drawing-layout-error[role=status]");
      for (const button of [
        submit,
        canvasTab,
        ".ai-drawing-layout-json-actions button",
      ]) {
        assert.ok(await page.$eval(button, (e) => e.disabled), button);
        await page.click(button);
      }
      assert.equal(await value(json), bad);
      assert.equal(await page.evaluate(() => probe.layouts.length), 1);
    }
    await checkCycle(jsonTab, cancel);
    pass("空串、残缺 JSON、越界框保留原文且不可误提交");
    await fill(json, JSON.stringify(next));
    await page.click(canvasTab);
    await wait("[data-layout-box].is-selected");
    await page.keyboard.press("ArrowRight");
    await page.click(jsonTab);
    assert.deepEqual(
      JSON.parse(await value(json)).items[0].box,
      [11, 20, 111, 120],
    );
    await page.click(cancel);
    await closed();
    await focused("#layout");
    assert.equal(await page.evaluate(() => probe.layouts.length), 1);
    pass("修复后画布键盘微调、JSON 回读及取消");

    await page.click("#layout");
    await wait("[data-layout-box].is-selected");
    await focused(".ai-drawing-layout-overlay");
    await checkCycle(canvasTab, submit);
    await page.keyboard.press("Escape");
    await closed();
    await focused("#layout");
    await openJson();
    await page.mouse.click(5, 5);
    await closed();
    await focused("#layout");
    pass("画布与 JSON 双向 Tab 循环，应用、取消、Esc、遮罩关闭后恢复焦点");

    await openProfile();
    await fill(label, "Late");
    await page.evaluate(() => {
      probe.hold = true;
    });
    await page.click(apply);
    await page.waitForFunction(() => !!probe.release);
    await page.keyboard.press("Escape");
    await closed();
    await page.evaluate(() => {
      probe.hold = false;
    });
    await openProfile();
    await page.evaluate(() => probe.release());
    assert.equal(await page.evaluate(() => probe.profiles.length), 2);
    assert.equal(await value(label), "Edited");
    pass("关闭后到达的复查结果不写回，也不影响新弹窗");

    await page.evaluate(() => {
      probe.graph.workflowHash = "graph-B";
    });
    await page.click(apply);
    const confirm = `${form} > .workflow-profile-check input`;
    await wait(confirm);
    assert.equal(await page.evaluate(() => probe.profiles.length), 2);
    assert.ok(await page.$eval(apply, (e) => e.disabled));
    const alertText = () =>
      page.$eval(".workflow-profile-modal [role=alert]", (e) =>
        e.textContent.trim(),
      );
    assert.match(await alertText(), /工作流已变更/);
    await page.click(confirm);
    await wait(`${apply}:enabled`);
    assert.equal(await alertText(), "", "确认新版本后应清除页脚提示");
    await page.click(apply);
    await closed();
    assert.equal(
      await page.evaluate(
        () => probe.profiles.at(-1).next.taskContract.profile.workflowHash,
      ),
      "graph-B",
    );
    pass("应用时图变化拦截，确认后才写回新版本");
    await openProfile();
    await wait('[data-review="enabled"]');
    assert.match(
      await page.$eval(".workflow-profile-review", (e) => e.innerText),
      /未返回执行计划/,
    );
    assert.match(
      await page.$eval('[data-review="enabled"]', (e) => e.innerText),
      /7.enabled[\s\S]*AI: 允许[\s\S]*预设: false/,
    );
    assert.equal(
      await page.$(
        ".workflow-profile-preview :is(input,select,textarea):enabled",
      ),
      null,
    );
    await fill(label, "Display only");
    await page.click(
      ".workflow-role:has([data-role=prompt]) input[type=checkbox]",
    );
    await page.click(apply);
    await closed();
    assert.equal(
      await page.evaluate(() => probe.item.taskContract.profile.revision),
      5,
    );
    await openProfile();
    await page.click(apply);
    await closed();
    assert.equal(
      await page.evaluate(() => probe.item.taskContract.profile.revision),
      5,
    );
    pass("旧版 exposed、无计划预览、只读控件与纯展示/重复应用不升版");
    await page.evaluate(() => probe.panel());
    const enter = ".api-settings-actions > button:first-child:enabled";
    const list = ".imagegen-editor-modal .workflow-app-list";
    const select =
      ".imagegen-editor-modal .workflow-profile-bar .custom-select-trigger";
    const openApps = async () => {
      await wait(enter);
      await page.click(enter);
      await wait(".workflow-profile-modal .workflow-app-name");
      await page.click(
        ".workflow-profile-modal .workflow-profile-bar > .workflow-profile-line button",
      );
      await wait(select);
    };
    const start = async () => {
      await page.click(select);
      await page.waitForFunction(() =>
        [...document.querySelectorAll(".custom-select-item")].some(
          (el) => el.innerText.trim() === "staged",
        ),
      );
      await page.evaluate(() =>
        [...document.querySelectorAll(".custom-select-item")]
          .find((el) => el.innerText.trim() === "staged")
          .click(),
      );
    };
    const count = () =>
      page.$$eval(list + " .workflow-app-name", (els) => els.length);
    await openApps();
    await page.evaluate(() => {
      probe.delay = true;
    });
    await start();
    await page.waitForFunction(() => !!probe.resume);
    await page.click(".imagegen-editor-modal .app-modal-close");
    await closed();
    await openApps();
    await page.evaluate(() => {
      probe.delay = false;
      probe.resume();
    });
    await wait(select + ":enabled");
    assert.equal(await count(), 1);
    assert.equal(await page.$(form), null);
    pass("真实面板：同地址重开后，旧转换返回不能创建应用或占用新绑定锁");
    await start();
    await wait(form + ":enabled [data-role=prompt]");
    const op = form + " > .workflow-profile-grid:first-child select";
    assert.equal(await value(op), "edit");
    assert.equal(await value("[data-syntax]"), "none");
    assert.match(await page.$eval(form, (e) => e.innerText), /Qwen/);
    assert.ok(await page.$('option[value="4.image"]:checked'));
    assert.ok(await page.$(apply + ":disabled"));
    await page.click(
      form +
        " > .workflow-profile-line .workflow-profile-check:last-child input",
    );
    await page.waitForFunction(() =>
      document
        .querySelector(".workflow-profile-form")
        ?.innerText.includes("12.image"),
    );
    await page.select(op, "process");
    assert.ok(await page.$(apply + ":disabled"));
    await page.evaluate(() =>
      [...document.querySelectorAll(".workflow-profile-form button")]
        .find((b) => b.innerText.includes("添加参考图"))
        .click(),
    );
    await wait(apply + ":enabled");
    const branch =
      form +
      " > .workflow-profile-line .workflow-profile-check:last-child input";
    const imageRole = form + " select:has(option[value=control])";
    await page.select(imageRole, "control");
    await page.click(branch);
    await wait(imageRole);
    assert.equal(await value(imageRole), "base");
    await page.select(imageRole, "mask");
    await page.click(branch);
    await wait(imageRole);
    assert.equal(await value(imageRole), "control");
    await wait("[data-plan]");
    assert.match(
      await page.$eval("[data-plan]", (e) => e.innerText),
      /3 \/ 11.*10 · SaveImage/,
    );
    await page.click(branch);
    await wait(imageRole);
    assert.equal(await value(imageRole), "mask");
    pass("已确认和手动添加的图片角色按 nodePath 恢复，计划随输出重读");
    await page.keyboard.press("Escape");
    await page.waitForSelector(form, { hidden: true });
    assert.equal(await count(), 1);
    pass("Qwen 图片初始化、输出重算、未知图片确认、无词处理与取消创建");
    await start();
    await wait(form + ":enabled [data-role=prompt]");
    await page.select("[data-role=prompt]", "1.brief");
    await page.select("[data-syntax]", "angle");
    const reviewText = (selector) => page.$eval(selector, (e) => e.innerText);
    await page.select("[data-role=steps]", "multiple");
    await page.click('[data-targets=steps] input[value="5.steps"]');
    await fill("[data-default=steps]", "21");
    await wait("[data-review=steps]");
    assert.match(
      await reviewText("[data-review=steps]"),
      /4.steps, 5.steps[\s\S]*预设: 21/,
    );
    await page.select("[data-role=width]", "5.steps");
    await wait(apply + ":disabled");
    await page.select("[data-role=width]", "");
    await page.select("[data-role=steps]", "off");
    assert.equal(await page.$("[data-default=steps]"), null);
    await page.select("[data-role=steps]", "");
    await wait("[data-default=steps]");
    assert.equal(await value("[data-default=steps]"), "");
    await page.select("[data-ai=steps]", "locked");
    await page.select("[data-ai=steps]", "");
    pass("标准字段多选、预览实际多落点、冲突、关闭及恢复自动和继承");
    assert.ok(
      await page.evaluate(() =>
        probe.stagedCalls.every(
          ({ controls }) => !controls.sampler_name && !controls.scheduler,
        ),
      ),
    );
    await page.click("[data-authorize=sampler_name]");
    const sampler = '[data-targets=sampler_name] input[value="4.sampler_name"]';
    await wait(sampler);
    assert.ok(await page.$(apply + ":disabled"));
    assert.equal(
      await page.$('[data-role=prompt] option[value="4.sampler_name"]'),
      null,
    );
    await page.click(sampler);
    await wait("[data-review=sampler_name]");
    assert.match(
      await reviewText("[data-review=sampler_name]"),
      /4.sampler_name[\s\S]*AI: 允许/,
    );
    assert.deepEqual(
      await page.evaluate(() => probe.stagedCalls.at(-1).controls),
      { sampler_name: { exposure: "advanced" } },
    );
    pass("采样候选只在该应用明确勾选后返回，不能代替提示词或放开调度器");
    await page.select("[data-role=steps]", "4.steps");
    await fill("[data-default=steps]", "18");
    await page.evaluate(() =>
      [...document.querySelectorAll(".workflow-profile-form button")]
        .find((b) => b.innerText.includes("添加参数"))
        .click(),
    );
    await page.select(
      ".workflow-profile-row .workflow-profile-wide select",
      "5.steps",
    );
    await page.select("[data-user=refineSteps]", "true");
    assert.equal(await value("[data-ai=refineSteps]"), "locked");
    await fill(".workflow-profile-row input[type=number][placeholder]", "7");
    const preview =
      '.workflow-profile-preview .drawing-workflow-fields input[aria-label="refineSteps"]';
    await wait(preview);
    assert.equal(await page.$eval(preview, (e) => e.placeholder), "7");
    assert.match(
      await reviewText("[data-review=refineSteps]"),
      /5.steps[\s\S]*工作台编辑: 允许 · AI: 禁止 · exposed: 禁止/,
    );
    assert.match(await reviewText("[data-plan]"), /7 \/ 11.*9 · SaveImage/);
    const addStructured = async (key) => {
      await page.evaluate(() =>
        [...document.querySelectorAll(".workflow-profile-form button")]
          .find((b) => b.innerText.includes("添加参数"))
          .click(),
      );
      await page.select(
        '.workflow-profile-row:has([data-ai=""]) .workflow-profile-wide select',
        `7.${key}`,
      );
      const root = `[data-structured=${key}]`;
      assert.ok(await page.$(`${root} [data-template]:disabled`));
      await page.select(`[data-user=${key}]`, "true");
      return root;
    };
    const meta = await addStructured("meta");
    await page.evaluate(() => {
      probe.unsafe = true;
    });
    await page.click(`${meta} [data-template]`);
    await page.waitForFunction(() =>
      document
        .querySelector(".workflow-profile-modal [role=alert]")
        ?.innerText.includes("安全范围"),
    );
    assert.equal(await page.$(`${meta} [data-key]`), null);
    await page.evaluate(() => {
      probe.unsafe = false;
    });
    await page.click(`${meta} [data-template]`);
    const amountField = `${meta} input[aria-label=count]`;
    await wait(amountField);
    assert.equal(await value(amountField), "5");
    await fill(amountField, "9007199254740993");
    await wait(apply + ":disabled");
    assert.match(await reviewText(`${meta} [role=alert]`), /安全范围/);
    await fill(amountField, "0");
    await page.select(`${meta} select[aria-label=flag]`, "false");
    const points = await addStructured("points");
    await page.click(`${points} [data-empty]`);
    await page.click(`${points} [data-add]`);
    await page.select(`${points} [data-type]`, "null");
    await page.click(`${points} [data-inherit]`);
    assert.equal(await page.$(`${points} [data-add]`), null);
    await page.click(`${points} [data-template]`);
    await wait(`${points} input[aria-label="[0]"]`);
    await fill(`${points} input[aria-label="[0]"]`, "-2.5");
    await wait("[data-review=meta]");
    assert.match(
      await reviewText("[data-review=meta]"),
      /"count":0,"flag":false/,
    );
    pass(
      "自定义模板按路径读取，拒绝不安全模板和输入，嵌套对象与数组可编辑和复位",
    );
    await page.evaluate(() => {
      probe.dropPrompt = true;
    });
    await page.click(apply);
    await page.waitForFunction(() =>
      document
        .querySelector(".workflow-profile-modal [role=alert]")
        ?.innerText.includes("主提示词"),
    );
    assert.equal(await count(), 1);
    await page.evaluate(() => {
      probe.dropPrompt = false;
    });
    await page.click(apply);
    await page.waitForSelector(form, { hidden: true });
    assert.equal(await count(), 2);
    pass("陌生字段与双阶段绑定、工作台独立授权实时预览、最终契约缺词拦截");
    await page.click(list + " > :last-child button:nth-child(3)");
    await wait("[data-authorize=sampler_name]");
    assert.match(await reviewText(".workflow-profile-modal"), /staged-4/);
    assert.equal(
      await page.$eval("[data-authorize=sampler_name]", (el) => el.checked),
      false,
    );
    assert.equal(await value(amountField), "0");
    pass("复制避开画布和库目录，结构化值保留但采样授权不继承");
    await wait(form + ":enabled [data-role=prompt]");
    await page.click(apply);
    await page.waitForSelector(form, { hidden: true });
    assert.equal(await count(), 3);
    const del = list + " > :last-child button:last-child";
    for (const action of ["cancel", "confirm"]) {
      const button = `.confirm-dialog-btn.${action}`;
      await page.click(del);
      await wait(button);
      await page.click(button);
      await page.waitForSelector(".confirm-dialog-overlay", { hidden: true });
      assert.equal(await count(), action === "cancel" ? 3 : 2);
    }
    assert.equal(await page.evaluate(() => probe.saved.length), 0);
    await page.click(".imagegen-editor-actions .primary");
    await closed();
    const saved = await page.evaluate(() => probe.saved.at(-1));
    assert.equal(saved.channels.length, 1);
    const ch = saved.channels[0];
    assert.equal(ch.model, "demo");
    assert.equal(ch.defaultSize, "960x1440");
    assert.equal(ch.models.length, 2);
    const created = ch.models[1];
    assert.deepEqual(JSON.parse(created.paramMap), {
      prompt: "1.brief",
      steps: "4.steps",
      refineSteps: "5.steps",
      sampler_name: "4.sampler_name",
      meta: "7.meta",
      points: "7.points",
    });
    assert.equal(created.taskContract.profile.revision, 1);
    assert.equal(created.taskContract.profile.imageSyntax, "angle");
    assert.deepEqual(created.taskContract.profile.defaults, {
      steps: 18,
      refineSteps: 7,
      meta: { items: [{ count: 0, flag: false }], empty: "" },
      points: [[-2.5, 2]],
    });
    assert.equal(created.agentControls.refineSteps.exposure, "locked");
    assert.equal(created.agentControls.sampler_name.exposure, "advanced");
    assert.equal(created.agentControls.steps, undefined);
    assert.equal(created.agentControls.scheduler, undefined);
    assert.equal(ch.models[0].agentControls.sampler_name, undefined);
    assert.equal(created.taskContract.profile.ui.refineSteps.editable, true);
    pass("独立入口：真实面板创建、复制、取消删除、确认删除、单渠道一次保存");
    await wait(enter);
    await page.click(enter);
    await page.click(
      ".workflow-profile-modal .workflow-app-list > :last-child button:nth-child(2)",
    );
    await wait(form + ":enabled [data-role=prompt]");
    assert.equal(await value("[data-role=prompt]"), "1.brief");
    await page.keyboard.press("Escape");
    await page.waitForSelector(form, { hidden: true });
    const expert = ".imagegen-comfy-expert";
    const taskText = `${expert} textarea[placeholder*=taskFamily]`;
    await page.$eval(taskText, (el) => {
      el.closest("details").open = true;
      el.closest(".imagegen-comfy-expert").open = true;
    });
    const previousTask = await value(taskText);
    const unsafeTask =
      '{"profile":{"defaults":{"meta":{"values":[9007199254740993]}}}}';
    await fill(taskText, unsafeTask);
    await page.click(".imagegen-editor-actions .primary");
    assert.equal(await page.evaluate(() => probe.saved.length), 1);
    assert.equal(await value(taskText), unsafeTask);
    assert.match(await reviewText(expert), /安全范围/);
    await fill(taskText, previousTask);
    pass("高级 JSON 超安全整数保留原文并拦截渠道落盘");
    const agentText = `${expert} textarea[placeholder*=exposure]`;
    await page.$eval(agentText, (el) => {
      el.closest("details").open = true;
    });
    const previousControls = await value(agentText);
    await fill(
      agentText,
      JSON.stringify({
        ...JSON.parse(previousControls),
        scheduler: { exposure: "advanced" },
      }),
    );
    await page.click(".imagegen-editor-actions .primary");
    assert.equal(await page.evaluate(() => probe.saved.length), 1);
    await page.click(list + " > :last-child button:nth-child(2)");
    await wait(form + ":enabled [data-authorize=scheduler]");
    assert.equal(
      await page.$eval("[data-authorize=scheduler]", (el) => el.checked),
      false,
    );
    assert.equal(
      await page.$eval("[data-authorize=sampler_name]", (el) => el.checked),
      true,
    );
    await page.keyboard.press("Escape");
    await page.waitForSelector(form, { hidden: true });
    await fill(agentText, previousControls);
    pass("高级 JSON 不能为调度器自行授权，不影响已有采样器声明");
    await fill(".imagegen-size-input", "896x1152");
    await page.click(".imagegen-editor-actions .primary");
    assert.equal(await page.evaluate(() => probe.saved.length), 1);
    await page.click(list + " > :last-child button:nth-child(2)");
    await wait(apply + ":enabled");
    await page.click(apply);
    await page.waitForSelector(form, { hidden: true });
    await page.click(".imagegen-editor-actions .primary");
    await closed();
    const revised = await page.evaluate(() => probe.saved.at(-1).channels[0]);
    assert.equal(revised.models[1].defaultSize, "896x1152");
    assert.equal(revised.models[1].taskContract.profile.revision, 2);
    assert.equal(revised.models[0].taskContract.profile.revision, 3);
    assert.equal(revised.defaultSize, "960x1440");
    pass("直接打开非主应用，修改尺寸须复核；版本递增且其他项不变");

    // ComfyUI 以应用行代替非 Comfy 渠道的 .imagegen-model-tab。
    await page.evaluate(() => probe.bindingPanel());
    // 等待新夹具提交，避免点击上一个渠道面板即将卸载的同名入口。
    await page.waitForFunction(
      () =>
        document.querySelector(".imagegen-table-model-id")?.textContent ===
        "route-B",
    );
    const rowDelete = `${list} > [data-active=true] button:last-child`;
    const barDelete = ".imagegen-model-actions-bar button.danger";
    const replace = ".imagegen-comfy-current-actions button:first-child";
    const snapshot = () =>
      page.evaluate((selector) => {
        const rows = [
          ...document.querySelectorAll(selector + " > .workflow-profile-line"),
        ];
        return {
          ...probe.binding.state,
          tabs: rows.map(
            (row) => row.querySelector(".workflow-app-name").textContent,
          ),
          active: rows.findIndex((row) => row.dataset.active === "true"),
          writes: probe.binding.writes,
        };
      }, list);
    const inFlight = () =>
      page.waitForFunction(
        () => !!probe.binding.release && probe.binding.state.comfyBinding,
      );
    const finish = async (fail = false, expectError = fail) => {
      await page.evaluate((bad) => probe.binding.release(bad), fail);
      await wait(rowDelete + ":enabled");
      await wait(barDelete + ":enabled");
      if (expectError) {
        await page.waitForFunction(() =>
          document
            .querySelector(
              ".imagegen-editor-modal .workflow-profile-bar [role=status]",
            )
            ?.textContent.includes("INVALID_OFFLINE"),
        );
        assert.equal(await page.$(form), null);
      }
    };
    async function replaceB() {
      await page.click(replace);
      const picker = ".imagegen-comfy-picker";
      await page.click(picker + " [role=combobox]");
      const option = picker + " [role=option]";
      await wait(option);
      assert.match(await page.$eval(option, (el) => el.textContent), /staged/);
      await page.click(option);
      await inFlight();
      // 换绑会收起应用列表，通过界面重新展开，不操作隐藏元素。
      await page.click(
        ".imagegen-comfy-current-actions .imagegen-comfy-manage-link",
      );
      await wait(rowDelete + ":disabled");
    }
    await openApps();
    const before = await snapshot();
    assert.deepEqual(
      before.models.map((m) => m.id),
      ["item-A", "item-B", "item-C"],
    );
    assert.equal(before.model, "route-B");
    assert.equal(before.activeModelIndex, 1);
    assert.equal(before.tabs.length, 3);
    assert.equal(before.active, 1);
    assert.equal(before.pending, false);
    assert.equal(before.writes, 0);
    assert.equal(before.comfyBinding, false);
    assert.equal(await page.$eval(rowDelete, (el) => el.innerText), "移除应用");
    for (const button of [rowDelete, barDelete])
      await wait(button + ":enabled");
    for (const begin of [start, replaceB]) {
      await begin();
      await inFlight();
      for (const button of [rowDelete, barDelete]) {
        await wait(button + ":disabled");
        assert.ok(
          await page.$eval(button, (el) => {
            // 确认鼠标实际按在目标上，不能因滚动或被遮挡而假通过。
            delete el.dataset.pressed;
            el.addEventListener(
              "pointerdown",
              () => {
                el.dataset.pressed = "yes";
              },
              { once: true },
            );
            return el.disabled;
          }),
        );
        await page.click(button);
        assert.equal(
          await page.$eval(button, (el) => el.dataset.pressed),
          "yes",
          button,
        );
        assert.equal(await page.$(".confirm-dialog-btn.confirm"), null);
        assert.deepEqual(await snapshot(), { ...before, comfyBinding: true });
      }
      await finish(true);
      assert.deepEqual(await snapshot(), before);
    }
    pass(
      "UI：新增和换绑中应用行、当前项工具栏两处删除均 disabled，点击不弹确认、不改草稿",
    );
    pass(
      "UI + 状态探针：新增、换绑返回非法 JSON，页签、models 全量、model、activeModelIndex 不变",
    );

    // 经真实菜单发起 B 换绑，仅在转换挂起期间注入删除，等 React 提交后才放行。
    const removeDuringBinding = async (id) => {
      await replaceB();
      assert.deepEqual(await snapshot(), { ...before, comfyBinding: true });
      await page.evaluate((key) => probe.binding.remove(key), id);
      await page.waitForFunction(() => probe.binding.state.models.length === 2);
      const removed = await snapshot();
      assert.equal(removed.comfyBinding, true);
      assert.equal(removed.tabs.length, 2);
      assert.deepEqual(
        removed.models,
        before.models.filter((m) => m.id !== id),
      );
      return removed;
    };
    const effects = () =>
      page.evaluate(() => ({
        status:
          document.querySelector(
            ".imagegen-editor-modal .workflow-profile-bar [role=status]",
          )?.textContent ?? "",
        preflights: probe.binding.preflights,
      }));
    const stale = [];
    for (const fail of [false, true]) {
      const withoutB = await removeDuringBinding("item-B");
      assert.equal(withoutB.activeModelIndex, 1);
      assert.equal(withoutB.model, "route-A");
      await finish(fail, false);
      assert.deepEqual(await snapshot(), { ...withoutB, comfyBinding: false });
      stale.push(await effects());
      await page.click(".imagegen-editor-modal .app-modal-close");
      await closed();
      await openApps();
    }
    assert.deepEqual(
      stale,
      [
        { status: "", preflights: 0 },
        { status: "", preflights: 0 },
      ],
      "删除 B 后，成功和失败均不得显示陈旧提示或触发预检",
    );
    pass("注入竞态：删除 B 后成功和失败均无提示、无预检，C 的映射和契约不变");
    const withoutA = await removeDuringBinding("item-A");
    await finish();
    const live = await effects();
    assert.match(live.status, /staged\.json/);
    assert.equal(live.preflights, 1);
    assert.equal(withoutA.activeModelIndex, 0);
    assert.equal(withoutA.model, "route-B");
    const after = await snapshot();
    assert.equal(after.activeModelIndex, 0);
    assert.equal(after.active, 0);
    assert.equal(after.model, "staged");
    assert.deepEqual(after.models, [
      {
        ...before.models[1],
        model: "staged",
        workflow: "staged.json",
        paramMap: "",
        paramsSchema: JSON.stringify({ inputs: [], marker: "staged" }),
      },
      before.models[2],
    ]);
    assert.equal(after.writes, 0);
    pass("注入竞态：删除 A 后按 itemId 换绑前移的 B，默认路由跟随，C 不变");

    await page.evaluate(() => {
      const data = new Map();
      Object.defineProperty(window, "localStorage", {
        configurable: true,
        value: {
          getItem: (key) => data.get(key) ?? null,
          setItem: (key, value) => data.set(key, value),
        },
      });
      probe.history(1);
    });
    const history = ".ai-drawing-history";
    const stage = ".ai-drawing-stage-carousel";
    const grid = ".ai-drawing-library-grid";
    const pager = ".ai-drawing-pagination";
    const panel = ".ai-drawing-workbench";
    await wait(grid);
    const height = () => page.$eval(stage, (el) => el.clientHeight);
    const beforeLoad = await height();
    await page.$eval("#controls", (el) => (el.style.height = "370px"));
    const afterLoad = await height();
    const overflow = () =>
      page.$eval(history, (el) => [
        el.scrollWidth - el.clientWidth,
        el.scrollHeight - el.clientHeight,
      ]);
    const [, vertical] = await overflow();
    await page.$eval(history, (el) => (el.scrollTop = el.scrollHeight));
    assert(await page.$eval(history, (el) => el.scrollTop > 0));
    await page.$eval(history, (el) => (el.scrollTop = 0));

    // 让内容完整放下，首末列悬停都不应改变滚动范围。
    await page.setViewport({ width: 1280, height: 1800 });
    await page.$eval(panel, (el) => (el.style.height = "1800px"));
    assert.deepEqual(await overflow(), [0, 0]);
    const edges = [];
    for (const column of [1, 5]) {
      const card = `${grid} > :nth-child(${column})`;
      await page.hover(card);
      assert(await page.$eval(card, (el) => el.matches(":hover")));
      edges.push(await overflow());
    }
    console.log({ beforeLoad, afterLoad, vertical, edges });
    assert.deepEqual(edges, [[0, 0], [0, 0]]);
    assert(beforeLoad > 0 && beforeLoad === afterLoad && vertical > 0);
    pass("参数加载后保留轮播与真实纵向滚动，首末列悬停不产生额外滚动条");

    const group = '.ai-drawing-history-views[aria-label="图库视图"]';
    const view = (name) => `${group} button[aria-label="${name}模式"]`;
    const selected = (name) => wait(`${view(name)}[aria-pressed=true]`);
    const center = `${stage} .is-center img`;
    await selected("组合");
    await page.focus(view("网格"));
    await page.keyboard.press("Space");
    await selected("网格");
    assert.equal(await page.$(stage), null);
    await page.click(`${pager} button:last-child`);
    await wait(`${grid} img[alt="sample-13"]`);
    await page.click(`${grid} .drawing-run-actions button:first-child`);
    assert.deepEqual(await page.evaluate(() => probe.run), ["13", "restore"]);
    await page.click(`${grid} img[alt="sample-13"]`);
    assert.deepEqual(await page.evaluate(() => probe.opened), [14, 13]);
    await page.click(view("轮播"));
    await wait(`${center}[alt="sample-13"]`);
    assert.equal(await page.$(`${grid}, ${pager}`), null);
    await page.click(".ai-drawing-stage-nav--next");
    await wait(`${center}[alt="sample-0"]`);
    await page.click(".ai-drawing-stage-nav--prev");
    await wait(`${center}[alt="sample-13"]`);
    await page.click(view("组合"));
    await wait(`${grid} img[alt="sample-13"]`);
    assert.equal(await page.$eval(".ai-drawing-page-info", (el) => el.textContent), "2 / 2");
    pass("键盘选网格、翻页、恢复和灯箱下标，轮播首尾循环，切回组合保留图片所在页");

    const search = ".ai-drawing-history-search";
    await fill(search, "missing");
    await wait(`${history} .ai-drawing-status-empty`);
    await selected("组合");
    await fill(search, "");
    await wait(`${center}[alt="sample-0"]`);
    for (const width of [280, 420, 520, 640]) {
      await page.$eval(panel, (el, w) => (el.style.width = `${w}px`), width);
      assert.equal((await overflow())[0], 0, `面板宽度 ${width}`);
      assert(await page.$eval(search, (el) => el.clientWidth > 48));
    }
    await page.click(view("网格"));
    await page.click(".ai-drawing-history-collapse");
    assert.equal(await page.$(`${grid}, ${group}`), null);
    await page.click(`${history} .ai-drawing-refresh-btn`);
    assert(await page.evaluate(() => probe.refreshed));
    await page.click(".ai-drawing-history-collapse");
    await selected("网格");
    await page.evaluate(() => probe.history(2));
    await wait(`${panel}[style*="900px"] ${grid}`);
    await selected("网格");
    await page.evaluate(() => {
      Object.defineProperty(window, "localStorage", {
        get() { throw new Error("storage unavailable"); },
      });
      probe.history(3);
    });
    await selected("组合");
    await page.click(view("轮播"));
    await selected("轮播");
    pass("窄栏不溢出，搜索、折叠、刷新、重挂载记忆和存储不可用回退");
  } catch (error) {
    console.error(
      errors,
      await page.evaluate(() => document.body.innerText.slice(-700)),
    );
    throw error;
  }
}

const userDataDir = await mkdtemp(join(tmpdir(), "snow-comfy-ui-"));
let browser;
try {
  browser = await puppeteer.launch({
    executablePath,
    userDataDir,
    headless: true,
    ignoreDefaultArgs: ["--hide-scrollbars"],
    pipe: true,
    defaultViewport: { width: 1280, height: 900 },
    args: [
      "--disable-gpu",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-extensions",
      "--no-first-run",
      "--no-proxy-server",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  });
  console.log(await browser.version());
  await smoke(await browser.newPage());
} finally {
  try {
    await browser?.close();
  } finally {
    await rm(userDataDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}
