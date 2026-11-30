import React, {useCallback, useEffect, useRef, useState} from 'react';
import {exampleProject, newProject, readProjects, saveProjects, validateSpec} from './model';
import Playfield from './Playfield';
import {downloadProject} from './engineExport';
import {BriefPanel, ObjectInspector, RulesPanel} from './EditorPanels';
import AssetPanel from './AssetPanel';
import {Button, Field, Hint, Icon, Mark, Modal, request, roles} from './ui';
import './styles.css';

const tabs=[['brief','file','需求单'],['rules','rules','玩法规格'],['scene','scene','场景编辑'],['assets','asset','资产库'],['play','play','试玩']];
const activeKey='playable-studio:active-project';
const roleColor={player:'#de8558',source:'#b5865d',delivery:'#5d9b88',decoration:'#6ca079'};
const time=(value)=>{const date=new Date(value);return Number.isNaN(+date)?'':new Intl.DateTimeFormat('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false}).format(date)};
const clone=value=>JSON.parse(JSON.stringify(value));
function load(){
  try{const saved=readProjects();return {projects:saved?.length?saved:[exampleProject()],error:''}}
  catch(e){return {projects:[exampleProject()],error:'未能读取本地项目。请先检查浏览器存储。'}}
}

export default function App(){
  const [initial]=useState(load),[projects,setProjects]=useState(initial.projects);
  const [active,setActive]=useState(()=>{try{return localStorage.getItem(activeKey)||initial.projects[0].id}catch{return initial.projects[0].id}});
  const [tab,setTab]=useState('scene'),[selected,setSelected]=useState(''),[dialog,setDialog]=useState(''),[mobileNav,setMobileNav]=useState(false);
  const [persistError,setPersistError]=useState(initial.error),[notice,setNotice]=useState(''),[issues,setIssues]=useState([]);
  const [capabilities,setCapabilities]=useState({model:false,image3d:false}),[serviceState,setServiceState]=useState('loading');
  const [exporting,setExporting]=useState(false),[run,setRun]=useState(0),[full,setFull]=useState(false);
  const titleInput=useRef(null), stage=useRef(null), activeRef=useRef(''), projectsRef=useRef(projects);
  projectsRef.current=projects;
  const project=projects.find(p=>p.id===active)||projects[0], spec=project.spec;
  const asset=spec.assets.find(a=>a.id===selected)||spec.assets[0];
  activeRef.current=project.id;
  const built=project.builtSpec, builtNumber=project.buildNumber||(built?1:0);
  const stale=!!built && JSON.stringify(spec)!==JSON.stringify(built);
  const capabilitiesLoad=useCallback(async()=>{
    setServiceState('loading');try{const caps=await request('/api/capabilities');if(typeof caps.model!=='boolean'||typeof caps.image3d!=='boolean')throw Error();setCapabilities(caps);setServiceState('ready')}
    catch{setCapabilities({model:false,image3d:false});setServiceState('error')}
  },[]);
  useEffect(()=>{void capabilitiesLoad()},[capabilitiesLoad]);
  useEffect(()=>{try{if(initial.error)return;saveProjects(projects);setPersistError('')}catch(e){setPersistError('浏览器存储空间不足或不可用，最近的修改仅保留在本次打开的页面中。')}},[projects,initial.error]);
  useEffect(()=>{try{localStorage.setItem(activeKey,project.id)}catch{}},[project.id]);
  useEffect(()=>{if(!notice)return;const t=setTimeout(()=>setNotice(''),4500);return()=>clearTimeout(t)},[notice]);
  useEffect(()=>{const change=()=>setFull(!!document.fullscreenElement);document.addEventListener('fullscreenchange',change);return()=>document.removeEventListener('fullscreenchange',change)},[]);
  const patch=useCallback((fields,id=activeRef.current)=>{
    setProjects(prev=>prev.map(p=>p.id===id?{...p,...(typeof fields==='function'?fields(p):fields),updatedAt:new Date().toISOString()}:p));
  },[]);
  function acceptParse(fields,id,base){
    const latest=projectsRef.current.find(p=>p.id===id);
    if(!latest||latest.spec!==base.spec||latest.brief!==base.brief){
      const message='解析期间需求或规格已修改，已保留最新草稿。请从最新正文重新解析。';
      setNotice(message);throw Error(message);
    }
    patch(fields,id);
    if(id===activeRef.current){setTab('rules');setIssues([]);setNotice('结构化草稿已更新，请核对规则、布局与运行参数。')}
  }
  function saveMedia(pid,id,values){patch(p=>({media:{...p.media,[id]:{...p.media?.[id],...values}}}),pid)}
  const changeSpec=(next)=>{patch({spec:next,specEdited:true});setIssues([])};
  const updateAsset=(values)=>changeSpec({...spec,assets:spec.assets.map(a=>a.id===asset.id?{...a,...values}:a)});
  const choose=(id)=>{setActive(id);setSelected('');setTab('scene');setMobileNav(false);setIssues([]);setNotice('')};
  const build=()=>{
    const errors=validateSpec(spec);setIssues(errors);
    if(errors.length)return;
    patch({builtSpec:clone(spec),buildNumber:builtNumber+1,builtAt:new Date().toISOString()});
    setRun(r=>r+1);setTab('play');setNotice('试玩版本 v'+(builtNumber+1)+' 已生成。');
  };
  const exportGame=async()=>{if(!built)return;setExporting(true);try{await downloadProject(built);setNotice('已导出 v'+builtNumber+' 的可编辑 Cocos 工程。')}catch(e){setIssues([e.message||'工程导出失败，请重试。'])}finally{setExporting(false)}};
  const saveNow=()=>{try{if(initial.error)throw Error(initial.error);saveProjects(projects);setPersistError('');setNotice('当前草稿已保存到本浏览器。')}catch{setPersistError('保存失败，请检查浏览器存储空间。')}};
  async function fullscreen(){try{if(document.fullscreenElement)await document.exitFullscreen();else if(stage.current?.requestFullscreen)await stage.current.requestFullscreen();else setNotice('当前浏览器未提供全屏功能。')}catch{setNotice('浏览器未允许进入全屏。')}}
  const openCreate=()=>{setDialog('create');setMobileNav(false)};
  const create=e=>{e.preventDefault();const title=titleInput.current.value.trim();if(!title)return;const p=newProject(title);setProjects(prev=>[...prev,p]);choose(p.id);setTab('brief');setDialog('');setNotice('新项目已创建。')};
  const addObject=e=>{e.preventDefault();const form=new FormData(e.currentTarget);const role=form.get('role'),name=form.get('name').trim();if(!name)return;const id='obj_'+crypto.randomUUID().slice(0,8);
    const a={id,name,role,color:roleColor[role],x:0,z:0};changeSpec({...spec,assets:[...spec.assets,a]});setSelected(id);setDialog('')};
  const sections=(key)=>{setTab(key);setIssues([])};
  const objectSelector=<div className="object-shelf"><div className="shelf-heading"><h3>场景对象 <span className="count">{spec.assets.length}</span></h3><button type="button" className="text-btn" disabled={spec.assets.length>=60} onClick={()=>setDialog('object')}><Icon name="plus" size={14}/>添加对象</button></div><div className="object-choices">{spec.assets.map(a=><button key={a.id} className={'object-choice '+(a.id===asset?.id?'chosen':'')} aria-pressed={asset?.id===a.id} onClick={()=>setSelected(a.id)}><span className="object-chip" style={{'--object-color':a.color}}><Icon name={roles[a.role]?.icon} size={17}/></span><span>{a.name||'未命名对象'}</span></button>)}</div></div>;
  return <div className="studio-shell">
    <a href="#studio-main" className="skip" onClick={e=>{e.preventDefault();document.getElementById('studio-main')?.focus()}}>跳到工作区</a>
    {mobileNav&&<button className="nav-overlay" aria-label="关闭项目导航" onClick={()=>setMobileNav(false)}/>}
    <aside className={'sidebar '+(mobileNav?'sidebar-open':'')} aria-label="工作室导航"><div className="brand"><Mark/><div><strong>Playable Studio</strong><small>3D 试玩工作室</small></div><button className="mobile-close icon-btn" aria-label="关闭导航" onClick={()=>setMobileNav(false)}><Icon name="close"/></button></div>
      <div className="side-divider"/><div className="projects-label"><span>我的项目</span><button title="新建项目" aria-label="新建项目" onClick={openCreate}><Icon name="plus" size={16}/></button></div>
      <nav className="project-list" aria-label="项目列表">{projects.map(p=><button key={p.id} aria-current={project.id===p.id?'page':undefined} className={project.id===p.id?'current':''} onClick={()=>choose(p.id)}><Icon name="scene" size={17}/><span>{p.title}</span>{p.id===project.id&&<i/>}</button>)}</nav>
      <div className="side-bottom"><button className="settings-control" onClick={()=>{setDialog('settings');setMobileNav(false)}}><Icon name="settings" size={17}/>模型与服务配置</button><div className="side-divider"/><div className="local-space"><span className="space-icon"><Icon name="stack" size={18}/></span><div><strong>本机工作空间</strong><small>浏览器本地存储</small></div></div></div>
    </aside>
    <div className="workspace"><header className="topbar"><div className="crumb"><button className="mobile-menu icon-btn" aria-label="打开项目导航" onClick={()=>setMobileNav(true)}><Icon name="menu"/></button><Icon name="panel" size={16}/><span>工作室</span><b>/</b><strong>项目工作台</strong></div><div className="save-status"><i className={persistError?'bad':''}/>{persistError?'保存异常':'本地工作空间'}</div></header>
    <main className="main" id="studio-main" tabIndex="-1"><div className="project-heading"><div><div className="title-line"><h1>{project.title}</h1><span className="project-format">3D 试玩</span></div><div className="project-meta"><span><Icon name="folder" size={14}/>Cocos 工程</span><i/><span><Icon name="clock" size={14}/>{persistError?'本次修改未保存':'草稿已保存'}{time(project.updatedAt)&&' · '+time(project.updatedAt)}</span></div></div>
      <div className="head-actions"><Button icon="download" disabled={!built||exporting} title={built?'导出已生成的试玩版本 v'+builtNumber:'先生成试玩版本，即可导出对应工程'} onClick={exportGame}>{exporting?'导出中…':'导出工程'}</Button><Button icon="play" primary onClick={build}>生成试玩</Button></div></div>
      {persistError&&<Hint error>{persistError}</Hint>}
      <nav className="tabs" aria-label="项目功能">{tabs.map(([key,icon,label])=><button key={key} className={key===tab?'active':''} aria-current={key===tab?'page':undefined} onClick={()=>sections(key)}><Icon name={icon} size={16}/>{label}{key==='play'&&built&&<i/>}</button>)}</nav>
      {!!issues.length&&<div className="issues" role="alert"><strong><Icon name="alert" size={16}/>请检查以下内容</strong><ul>{issues.map((issue,i)=><li key={i}>{issue}</li>)}</ul></div>}
      <div key={project.id} className="tab-content">{tab==='brief'?<BriefPanel project={project} patch={patch} capabilities={capabilities} onParsed={acceptParse}/>:
      tab==='rules'?<><RulesPanel spec={spec} change={changeSpec} origin={project.parseMethod}/><div className="save-row"><Button icon="save" onClick={saveNow}>保存规格</Button></div></>:
      tab==='assets'?<AssetPanel project={project} selected={asset?.id} setSelected={setSelected} capabilities={capabilities} saveMedia={saveMedia} goScene={()=>sections('scene')}/>:
      tab==='scene'?<><div className="scene-grid"><section className="panel scene-panel" ref={stage}><div className="scene-header"><h2><Icon name="scene" size={18}/>场景视图</h2><div className="scene-tools"><span><i/>实时预览</span><button className="icon-btn" title={full?'退出全屏':'全屏场景'} aria-label={full?'退出全屏':'全屏场景'} onClick={fullscreen}><Icon name="fit" size={15}/></button></div></div>
        <div className="viewport"><Playfield spec={spec} playing={false} selectedId={asset?.id} onSelect={setSelected}/><div className="view-tag"><Icon name="view" size={13}/>等距视图</div><div className="orientation" aria-label="坐标轴 X、Y、Z"><svg viewBox="0 0 49 46" aria-hidden="true"><g fill="none" strokeWidth="1.7"><path d="M22 24V6" stroke="#537965"/><path d="m22 24 17 8" stroke="#976359"/><path d="m22 24-15 9" stroke="#567a9a"/></g><g fontSize="8" fontFamily="monospace"><text x="20" y="6" fill="#476d59">Y</text><text x="40" y="36" fill="#8e5348">X</text><text x="1" y="38" fill="#526e8b">Z</text></g></svg></div></div>
        {objectSelector}</section><ObjectInspector asset={asset} onChange={updateAsset} onRemove={()=>setDialog('remove')}/></div>
        <div className="scene-footer"><span><Icon name="info" size={15}/>选择对象调整位置和颜色，生成试玩以验证交互。</span><button className="text-btn" onClick={saveNow}><Icon name="save" size={14}/>保存场景</button></div></>:
      <section className="panel play-panel"><div className="section-heading"><div><h2>浏览器试玩 {built&&<span className="pill green">v{builtNumber}</span>}</h2><p>{built?(stale?'草稿有新修改。当前试玩与导出仍使用这个已生成版本。':'此试玩使用已冻结的规格和场景。'):'生成试玩后，可以在这里操作游戏并验证目标。'}</p></div>{built&&<Button icon="refresh" onClick={()=>setRun(x=>x+1)}>重新开始</Button>}</div>
       {built?<div className="playing-stage"><Playfield key={project.id+'-'+builtNumber+'-'+run} spec={built} playing={true}/></div>:<div className="empty-play"><Icon name="play" size={34}/><h3>还没有试玩版本</h3><Button icon="play" primary onClick={build}>从当前草稿生成试玩</Button></div>}
       {built&&<div className="play-foot"><span><Icon name="pin" size={15}/>交付目标 <strong>{built.runtime.goal}</strong></span><span><Icon name="cube" size={15}/>携带上限 <strong>{built.runtime.capacity}</strong></span><span><Icon name="rules" size={15}/>{built.runtime.interaction==='tap'?'手动交互':'自动交互'}</span></div>}</section>}</div>
    </main></div>
    {notice&&<div className="toast" role="status"><Icon name="check" size={17}/><span>{notice}</span><button aria-label="关闭通知" onClick={()=>setNotice('')}><Icon name="close" size={14}/></button></div>}
    {dialog==='create'&&<Modal title="新建项目" close={()=>setDialog('')}><form onSubmit={create}><Field label="项目名称"><input ref={titleInput} autoFocus required maxLength="100" placeholder="例如，海边咖啡店"/></Field><div className="dialog-actions"><Button onClick={()=>setDialog('')}>取消</Button><Button primary type="submit" icon="plus">创建项目</Button></div></form></Modal>}
    {dialog==='object'&&<Modal title="添加场景对象" close={()=>setDialog('')}><form onSubmit={addObject}><Field label="对象名称"><input name="name" autoFocus required maxLength="80" placeholder="例如，木质货柜"/></Field><Field label="对象角色"><select name="role" defaultValue="decoration">{Object.entries(roles).map(([key,r])=><option key={key} value={key}>{r.name}</option>)}</select></Field><div className="dialog-actions"><Button onClick={()=>setDialog('')}>取消</Button><Button primary type="submit" icon="plus">添加到场景</Button></div></form></Modal>}
    {dialog==='remove'&&asset&&<Modal title={'移除「'+asset.name+'」？'} close={()=>setDialog('')}><p>这会从当前草稿移除对象。已生成的试玩版本会保留。</p><div className="dialog-actions"><Button onClick={()=>setDialog('')}>取消</Button><Button onClick={()=>{changeSpec({...spec,assets:spec.assets.filter(a=>a.id!==asset.id)});setSelected('');setDialog('')}}>确认移除</Button></div></Modal>}
    {dialog==='settings'&&<Modal title="模型与服务配置" close={()=>setDialog('')}><p>在本地服务的环境文件中填写以下配置，重启服务后刷新连接状态。</p>
      <div className="service-row"><Icon name="text"/><div><strong>需求解析模型</strong><code>MODEL_BASE_URL · MODEL_API_KEY · MODEL_NAME</code></div><span className="pill">{capabilities.model?'已配置':'未配置'}</span></div>
      <div className="service-row"><Icon name="image"/><div><strong>Meshy 图生 3D</strong><code>MESHY_API_KEY</code></div><span className="pill">{capabilities.image3d?'已配置':'未配置'}</span></div>
      {serviceState==='error'&&<Hint error>无法连接本地模型服务。你仍可手工编辑、使用本地规则解析和生成试玩。</Hint>}
      <div className="dialog-actions"><Button icon="refresh" disabled={serviceState==='loading'} onClick={capabilitiesLoad}>刷新状态</Button><Button primary onClick={()=>setDialog('')}>完成</Button></div></Modal>}
  </div>
}
