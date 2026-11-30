import React, {useEffect, useRef, useState} from 'react';
import {Button, Field, Hint, Icon, roles, request, postOptions} from './ui';
import {draftFromText, readBriefFile} from './model';

export function BriefPanel({project,patch,onParsed,capabilities}) {
  const input = useRef(null);
  const [busy,setBusy]=useState(''), [error,setError]=useState(''), [method,setMethod]=useState('local');
  const [confirm,setConfirm]=useState(false);
  const projectId=project.id;
  async function upload(file){
    if(!file) return;
    setBusy('upload');setError('');setConfirm(false);
    try {const text=await readBriefFile(file);if(!text.trim())throw Error('文件没有可读取的文本。请上传带文本层的 PDF，或直接粘贴需求。');
      patch({brief:text,sourceName:file.name},projectId);
    } catch(e){setError(e.message)} finally{setBusy('');if(input.current)input.current.value=''}
  }
  async function parse(){
    setError('');setConfirm(false);setBusy('parse');
    try{
      const spec=method==='model'?(await request('/api/parse',postOptions({text:project.brief,title:project.title}))).spec:await draftFromText(project.brief,project.title);
      if(!spec?.runtime || !Array.isArray(spec?.assets)||!Array.isArray(spec?.rules))throw Error('解析服务返回的规格不完整，请检查模型配置并重试。');
      onParsed({spec,parseMethod:method,specEdited:false},projectId,{brief:project.brief,spec:project.spec});
    }catch(e){setError(e.message)}finally{setBusy('')}
  }
  return <section className="panel detail-panel">
    <div className="section-heading"><div><h2>策划需求单</h2><p>导入一份文档，或在这里直接编写需求。</p></div>
      <Button icon="up" disabled={!!busy} onClick={()=>input.current.click()}>{busy==='upload'?'读取中…':'导入文档'}</Button>
      <input className="sr-only" tabIndex="-1" type="file" ref={input} aria-label="上传需求文档" accept=".txt,.md,.pdf,.docx" onChange={e=>upload(e.target.files?.[0])}/>
    </div>
    <div className="brief-meta"><span><Icon name="file" size={15}/>{project.sourceName||'需求正文'}</span><span>TXT / MD / PDF / DOCX</span></div>
    <textarea className="brief-text" aria-label="需求正文" placeholder="写下玩家要做什么、目标是什么，需要哪些角色、设施和场景。" value={project.brief||''} disabled={!!busy} onChange={e=>{setConfirm(false);patch({brief:e.target.value,sourceName:''})}}/>
    <div className="brief-bottom"><span>{(project.brief||'').length.toLocaleString()} 字符</span><span>编辑后自动保存在此浏览器</span></div>
    <div className="parse-box"><Field label="解析方式"><select aria-label="解析方式" disabled={!!busy} value={method} onChange={e=>{setMethod(e.target.value);setConfirm(false)}}><option value="local">本地规则提取</option><option value="model" disabled={!capabilities.model}>模型解析{capabilities.model?'':'（未配置）'}</option></select></Field><div className="parse-note">{method==='model'?'解析时，正文将发送至已配置的模型服务。':'本地提取使用搬运、交付模板，生成后请核对玩法与数值。'}</div><Button primary icon="wand" disabled={!!busy||!project.brief?.trim()} onClick={()=>{if(project.specEdited||project.parseMethod||project.spec?.summary)setConfirm(true);else parse()}}>{busy==='parse'?'解析中…':'解析需求'}</Button></div>
    {confirm&&<div className="inline-confirm"><span>重新解析将替换当前玩法、场景和资产草稿，已生成的试玩版本会保留。</span><Button subtle onClick={()=>setConfirm(false)}>取消</Button><Button onClick={parse}>替换草稿并解析</Button></div>}
    {error&&<Hint error>{error}</Hint>}
  </section>
}

export function RulesPanel({spec,change,origin}) {
  const runtime=(key,value)=>change({...spec,runtime:{...spec.runtime,[key]:value}});
  const rule=(i,key,value)=>change({...spec,rules:spec.rules.map((r,n)=>n===i?{...r,[key]:value}:r)});
  return <div className="panel-stack"><section className="panel detail-panel">
    <div className="section-heading"><div><h2>试玩规格</h2><p>{origin==='model'?'模型解析草稿。':origin==='local'?'本地规则提取草稿。':''}运行参数会写入下次生成的试玩和工程。</p></div><Icon name="rules"/></div>
    <Field label="试玩名称"><input value={spec.title} maxLength="120" onChange={e=>change({...spec,title:e.target.value})}/></Field>
    <Field label="玩法摘要"><textarea rows="3" maxLength="5000" value={spec.summary} onChange={e=>change({...spec,summary:e.target.value})}/></Field>
    <div className="runtime-fields">{[['goal','目标交付数'],['capacity','携带上限'],['reward','单件奖励']].map(([key,title])=><Field key={key} label={title}><input type="number" min="1" max={key==='goal'?100:key==='capacity'?20:1000} step="1" value={spec.runtime[key]} onChange={e=>runtime(key,e.target.value===''?'':Number(e.target.value))}/></Field>)}
    <Field label="交互方式"><select value={spec.runtime.interaction} onChange={e=>runtime('interaction',e.target.value)}><option value="auto">靠近自动交互</option><option value="tap">靠近后手动交互</option></select></Field></div>
  </section><section className="panel detail-panel"><div className="section-heading"><div><h2>玩法规则</h2><p>记录触发条件与预期结果。可执行行为由上方参数与场景对象角色决定。</p></div><Button icon="plus" disabled={spec.rules.length>=50} onClick={()=>change({...spec,rules:[...spec.rules,{name:'新规则',trigger:'',result:''}]})}>添加规则</Button></div>
    <div className="rule-list">{spec.rules.map((r,i)=><div className="rule-edit" key={i}><div className="rule-head"><span className="rule-index">{String(i+1).padStart(2,'0')}</span><input aria-label={'规则 '+(i+1)+' 名称'} value={r.name} onChange={e=>rule(i,'name',e.target.value)}/><button className="icon-btn" aria-label={'删除规则 '+(i+1)} onClick={()=>change({...spec,rules:spec.rules.filter((_,n)=>n!==i)})}><Icon name="trash" size={16}/></button></div><div className="rule-fields"><Field label="触发条件"><textarea rows="2" value={r.trigger} onChange={e=>rule(i,'trigger',e.target.value)}/></Field><Field label="预期结果"><textarea rows="2" value={r.result} onChange={e=>rule(i,'result',e.target.value)}/></Field></div></div>)}</div>
  </section></div>
}

export function ObjectInspector({asset,onChange,onRemove}){
  if(!asset)return <aside className="panel inspector"><div className="section-heading"><h2>对象属性</h2></div><p className="muted">选择或添加场景对象以编辑属性。</p></aside>;
  return <aside className="panel inspector"><div className="inspector-title"><span><Icon name="sliders" size={17}/>对象属性</span></div>
    <div className="object-intro"><span className="object-chip large" style={{'--object-color':asset.color}}><Icon name={roles[asset.role]?.icon} size={24}/></span><div><strong>{asset.name||'未命名对象'}</strong><small>{roles[asset.role]?.name||'未指定角色'}</small></div></div>
    <Field label="对象名称"><input value={asset.name} maxLength="80" onChange={e=>onChange({name:e.target.value})}/></Field>
    <Field label="玩法角色"><select value={asset.role} onChange={e=>onChange({role:e.target.value})}>{Object.entries(roles).map(([key,r])=><option key={key} value={key}>{r.name}</option>)}</select></Field>
    <div className="property-group"><h3><Icon name="focus" size={15}/>场景坐标</h3><div className="axis-fields">{['x','z'].map(key=><label key={key} className={'axis '+key}><span>{key.toUpperCase()}</span><input aria-label={key.toUpperCase()+' 坐标'} type="number" min="-8" max="8" step=".25" value={asset[key]} onChange={e=>onChange({[key]:e.target.value===''?'':Number(e.target.value)})}/></label>)}</div></div>
    <div className="property-group"><h3><Icon name="cube" size={15}/>外观材质</h3><label className="swatch"><input aria-label="对象颜色" type="color" value={asset.color} onChange={e=>onChange({color:e.target.value})}/><code>{asset.color.toUpperCase()}</code><Icon name="down" size={14}/></label></div>
    <button className="delete-object" onClick={onRemove}><Icon name="trash" size={14}/>移除对象</button>
  </aside>
}
