const STORAGE_KEY = 'playable-studio.projects.v1';
const roles = ['player', 'source', 'delivery', 'decoration'];
const defaultRuntime = { goal: 3, capacity: 2, reward: 5, interaction: 'auto' };

function starterAssets() {
  return [
    {id:'chef', name:'面包师', role:'player', color:'#5089a7', x:0, z:1},
    {id:'oven', name:'烤炉', role:'source', color:'#ed9969', x:-3, z:-1},
    {id:'counter', name:'交付柜台', role:'delivery', color:'#5a9d91', x:3, z:0},
    {id:'plant', name:'盆栽', role:'decoration', color:'#789565', x:1, z:-3},
  ];
}
function workflowRules(interaction) {
  return [
    {name:'领取商品',trigger:interaction === 'tap' ? '抵达工作站并点击取货' : '靠近生产工作站',result:'在携带上限内获得商品'},
    {name:'交付订单',trigger:'携带商品到达交付柜台',result:'交出商品，累计交付数量与金币'},
    {name:'完成试玩',trigger:'累计交付达到目标数量',result:'显示完成反馈，可以重玩'},
  ];
}
function baseSpec(title) {
  return {title, summary:'', rules:workflowRules('auto'), assets:starterAssets(), runtime:{...defaultRuntime}};
}
export function newProject(title='未命名项目') {
  const safeTitle = String(title).trim().slice(0,100) || '未命名项目';
  const spec = baseSpec(safeTitle);
  spec.assets = spec.assets.slice(0,3).map((a,i)=>({...a,name:['玩家','生产工作站','交付区'][i]}));
  return {id:crypto.randomUUID(), title:safeTitle, brief:'', spec, builtSpec:null, updatedAt:new Date().toISOString()};
}
export function exampleProject() {
  const project = newProject('烘焙工坊');
  project.brief='玩家操控面包师，靠近烤炉自动领取面包，每次最多携带 2 个。将面包送到柜台，每份奖励 5 枚金币，累计交付 3 份完成试玩。店内放置一盆绿植。';
  project.spec={...baseSpec(project.title), summary:'从烤炉领取面包，送到柜台完成三份订单。'};
  project.builtSpec=structuredClone(project.spec);
  return project;
}
function matchNumber(text, patterns, fallback, max) {
  for (const pattern of patterns) {
    const hit = text.match(pattern);
    if (hit) {
      const number=Number(hit[1]);
      if (Number.isInteger(number) && number>=1 && number<=max) return number;
    }
  }
  return fallback;
}
export function draftFromText(text,title='试玩项目') {
  const source=String(text).replace(/[０-９]/g,c=>String(c.charCodeAt(0)-0xff10)).trim();
  if (!source) throw new Error('请先粘贴或导入需求单。');
  const spec=baseSpec(title);
  spec.summary=source.slice(0,1200);
  const runtime={
    goal:matchNumber(source,[/(?:累计交付|累计送达|目标交付|完成|交付目标)[^。；，\d]{0,6}(\d+)\s*(?:份|单|个|次|件|笔)/,/(\d+)\s*(?:份|单|件)\s*(?:后)?(?:完成|通关)/],3,100),
    capacity:matchNumber(source,[/(?:携带上限|最多携带|最多可携带|可携带|容量|背包上限)\D{0,5}(\d+)/],2,20),
    reward:matchNumber(source,[/(?:奖励|获得|赚取)\s*(\d+)\s*(?:枚|个|点)?\s*(?:金币|金钱|硬币|积分)/],5,1000),
    interaction:/(?:点击|点按|手动)(?:按钮)?(?:领取|取货|拾取|收取|领取商品)/.test(source)?'tap':'auto',
  };
  spec.runtime=runtime;
  spec.rules=workflowRules(runtime.interaction);
  const objects=spec.assets.slice(0,3);
  objects[0].name=source.match(/面包师|咖啡师|厨师|店员|工人|农夫/)?.[0] || '玩家';
  objects[1].name=source.match(/(?:咖啡机|果汁机|压榨机|汉堡机|生产线|工作台|烤炉|烤箱|货架|农田)/)?.[0] || '生产工作站';
  objects[2].name=source.match(/(?:交付柜台|收银台|收货台|交付点|交货区|柜台|码头)/)?.[0] || '交付区';
  if (/绿植|盆栽|植物/.test(source)) objects.push(spec.assets[3]);
  spec.assets=objects;
  return spec;
}
const isText=(v,max)=>typeof v==='string' && v.trim().length>0 && v.length<=max;
const within=(v,min,max)=>Number.isFinite(v) && v>=min && v<=max;
export function validateSpec(s) {
  if (!s || typeof s !== 'object') return ['缺少玩法规格。'];
  const errors=[];
  if (!isText(s.title,120)) errors.push('请填写 120 字以内的场景名。');
  if (typeof s.summary!=='string' || s.summary.length>5000) errors.push('描述最多 5000 字。');
  if (!Array.isArray(s.rules)||s.rules.length<1||s.rules.length>50||s.rules.some(r=>!r||!['name','trigger','result'].every(k=>isText(r[k],600)))) errors.push('每条规则需要名称、触发条件和结果（最多 50 条）。');
  if (!Array.isArray(s.assets)||s.assets.length<3||s.assets.length>60) errors.push('场景需要 3 至 60 个对象。');
  else {
    const ids=new Set();
    for (const a of s.assets) {
      if (!a || !isText(a.id,100) || ids.has(a.id) || !isText(a.name,120) || !roles.includes(a.role) || !/^#[0-9a-f]{6}$/i.test(a.color) || !within(a.x,-8,8) || !within(a.z,-8,8)) {errors.push('检查对象的唯一 ID、名称、颜色和坐标（−8 到 8）。');break;}
      ids.add(a.id);
    }
    if(s.assets.filter(a=>a?.role==='player').length!==1 || !s.assets.some(a=>a?.role==='source') || !s.assets.some(a=>a?.role==='delivery')) errors.push('需要一名玩家、至少一个生产工作站和一个交付区。');
    const sources=s.assets.filter(a=>a?.role==='source'), destinations=s.assets.filter(a=>a?.role==='delivery');
    if(sources.some(a=>destinations.some(b=>Math.hypot(a.x-b.x,a.z-b.z)<1))) errors.push('请让工作站与交付区相隔至少一格。');
  }
  const r=s.runtime;
  if (!r||!Number.isInteger(r.goal)||!within(r.goal,1,100)||!Number.isInteger(r.capacity)||!within(r.capacity,1,20)||!Number.isInteger(r.reward)||!within(r.reward,1,1000)||!['auto','tap'].includes(r.interaction)) errors.push('检查目标（1–100）、容量（1–20）、奖励（1–1000）及取货方式。');
  return errors;
}
export function readProjects(storage=window.localStorage) {
  const serialized=storage.getItem(STORAGE_KEY);
  if(serialized===null) return [exampleProject()];
  const parsed=JSON.parse(serialized);
  if (!Array.isArray(parsed) || parsed.some(p=>!p?.id||typeof p.title!=='string'||typeof p.brief!=='string'||!p.spec?.runtime||!Array.isArray(p.spec.assets)||!Array.isArray(p.spec.rules))) throw new Error('本机项目数据无法读取。请检查浏览器存储。');
  return parsed;
}
export function saveProjects(projects,storage=window.localStorage) {
  storage.setItem(STORAGE_KEY,JSON.stringify(projects));
}
export async function readBriefFile(file) {
  if (!file||!file.size) throw new Error('文件为空。');
  if (file.size>15*1024*1024) throw new Error('单个需求文件最大 15 MB。');
  const ext=file.name.toLowerCase().split('.').pop();
  let result='';
  if (['txt','md','markdown'].includes(ext)) result=await file.text();
  else if (ext==='docx') {
    const {unzipSync,strFromU8}=await import('fflate');
    const entry='word/document.xml';
    const files=unzipSync(new Uint8Array(await file.arrayBuffer()),{filter:f=>f.name===entry&&f.originalSize<=12*1024*1024});
    if(!files[entry]) throw new Error('未找到可读取的 Word 正文，或解压后正文过大。');
    const xml=new DOMParser().parseFromString(strFromU8(files[entry]),'application/xml');
    if(xml.querySelector('parsererror')) throw new Error('Word 文档结构损坏。');
    result=Array.from(xml.getElementsByTagNameNS('*','p'),p=>Array.from(p.getElementsByTagNameNS('*','t'),t=>t.textContent).join('')).join('\n');
  } else if(ext==='pdf') {
    const pdfjs=await import('pdfjs-dist');
    const worker=await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    pdfjs.GlobalWorkerOptions.workerSrc=worker.default;
    const task=pdfjs.getDocument({data:new Uint8Array(await file.arrayBuffer()),isEvalSupported:false,useSystemFonts:true});
    try {
      const pdf=await task.promise;
      if(pdf.numPages>100) throw new Error('请选取 100 页以内的需求文档。');
      for(let n=1;n<=pdf.numPages;n++) {
        const page=await pdf.getPage(n);
        const content=await page.getTextContent();
        result+=content.items.map(item=>item.str||'').join(' ')+'\n';
        if(result.length>160000) throw new Error('需求正文过长，请按关卡拆分后导入。');
      }
    } finally {await task.destroy();}
  } else throw new Error('支持 TXT、Markdown、PDF 和 DOCX。');
  if(!result.trim()) throw new Error('没有提取到文字。扫描件请先识别文字，或直接粘贴需求。');
  if(result.length>160000) throw new Error('需求正文过长，请按关卡拆分后导入。');
  return result.trim();
}
