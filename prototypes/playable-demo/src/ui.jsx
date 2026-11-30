import React, {useEffect, useRef} from 'react';

const paths = {
  stack: 'M3 7l9-5 9 5-9 5z M3 12l9 5 9-5 M3 17l9 5 9-5',
  folder: 'M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  plus: 'M12 5v14 M5 12h14', close:'M6 6l12 12 M18 6L6 18', check:'m4 12 5 5L20 6',
  down:'m7 10 5 5 5-5', right:'m9 5 7 7-7 7', next:'M4 12h15 m-6-6 6 6-6 6',
  file:'M6 3h8l4 4v14H6z M13 3v5h5 M9 12h6 M9 16h5',
  rules:'M4 6h16 M4 12h16 M4 18h16 M8 4v4 M15 10v4 M9 16v4',
  scene:'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10',
  asset:'M3 4h7v7H3z M14 4h7v7h-7z M3 15h7v6H3z M14 15h7v6h-7z',
  play:'m8 4 12 8-12 8z', download:'M12 3v12 m-5-5 5 5 5-5 M4 16v4h16v-4',
  save:'m4 5 2-2h11l4 4v14H3V5z M7 3v6h9V3 M7 21v-8h10v8',
  sliders:'M5 3v18 M12 3v18 M19 3v18 M2 9h6 M9 15h6 M16 7h6',
  settings:'M12 2 14 5l4-.3.8 3.8 3.2 2.2-2 3.4.2 3.8-3.9.8L12 22l-2.5-2.8-4-.3-.7-4L2 12l2.7-2.9.7-4 4-.3z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  up:'M12 16V3 m-5 5 5-5 5 5 M3 15v6h18v-6', text:'M4 5h16 M12 5v14 M8 19h8',
  replace:'M3 7h16l-4-4 M21 17H5l4 4', trash:'M3 6h18 M7 6l1 15h8l1-15 M9 6V3h6v3',
  person:'M15 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0 M5 20v-2a7 7 0 0 1 14 0v2',
  pin:'M19 10c0 5-7 11-7 11S5 15 5 10a7 7 0 0 1 14 0z M14 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0',
  store:'M3 10l2-6h14l2 6 M3 10h18 M5 10v10h14V10 M9 20v-7h6v7',
  view:'M2 12s3-6 10-6 10 6 10 6-3 6-10 6S2 12 2 12z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0',
  fit:'M3 9V3h6 M15 3h6v6 M21 15v6h-6 M9 21H3v-6',
  image:'M3 4h18v16H3z M3 17l5-5 4 4 3-3 6 5 M16 9h.01',
  link:'M9 15l6-6 M7 14l-1 1a3.5 3.5 0 0 0 5 5l3-3 M17 10l1-1a3.5 3.5 0 0 0-5-5l-3 3',
  alert:'m12 3 10 18H2z M12 9v4 M12 17v.01', info:'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v6 M12 7v.01',
  menu:'M3 6h18 M3 12h18 M3 18h18', wand:'m4 20 12-12 3 3L7 23z M8 4v4 M6 6h4 M19 2v4 M17 4h4',
  cube:'M3 7l9-5 9 5v10l-9 5-9-5z M3 7l9 5 9-5 M12 12v10',
  grid:'M5 3v18 M12 3v18 M19 3v18 M2 5h20 M2 12h20 M2 19h20',
  refresh:'M20 8a9 9 0 1 0 .5 8 M20 3v6h-6', clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 6v6l4 2',
  lock:'M5 10h14v11H5z M8 10V7a4 4 0 1 1 8 0v3',
  panel:'M3 4h18v16H3z M9 4v16', focus:'M3 10V5h5 M16 5h5v5 M21 14v5h-5 M8 19H3v-5 M10 12h4 M12 10v4',
  tune:'M4 8h9 M17 8h3 M4 16h3 M11 16h9 M15 6v4 M9 14v4', edit:'m4 16 12-12 4 4L8 20l-5 1z M14 6l4 4',
};
export function Icon({name,size=18,...props}) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" {...props}><path d={paths[name] || paths.cube}/></svg>;
}
export function Mark(){return <svg aria-hidden="true" className="brandmark" viewBox="0 0 36 37" fill="none"><path d="m18 1 15 8.5-15 8.6L3 9.5z" fill="#93F2BC"/><path d="m3 12 13.8 8v15.4L3 27.5z" fill="#75DFA5"/><path d="m33 12-13.8 8v15.4L33 27.5z" fill="#439D78"/><path d="m13 9.8 5-2.8 5 2.8-5 2.8z" fill="#1F4037"/></svg>}
export function Button({icon,children,primary=false,subtle=false,...props}){return <button type="button" className={'btn '+(primary?'btn-primary':subtle?'btn-subtle':'btn-default')} {...props}>{icon && <Icon name={icon} size={16}/>}{children}</button>}
export function Modal({title,close,children}){
  const ref=useRef(null);
  useEffect(()=>{const d=ref.current; d.showModal();return ()=>{d.close()}},[]);
  return <dialog ref={ref} className="dialog" aria-label={title} onCancel={e=>{e.preventDefault();close()}}><div className="dialog-header"><h2>{title}</h2><button className="icon-btn" aria-label="关闭" onClick={close}><Icon name="close"/></button></div>{children}</dialog>
}
export const roles={player:{name:'玩家',icon:'person'},source:{name:'取货点',icon:'store'},delivery:{name:'交付点',icon:'pin'},decoration:{name:'装饰',icon:'cube'}};
export function Field({label,children}){return <label className="field"><span>{label}</span>{children}</label>}
export function Hint({children,error=false}){return <div className={'hint '+(error?'error':'')} role={error?'alert':undefined}><Icon name={error?'alert':'info'} size={16}/><span>{children}</span></div>}
export async function request(url,opts){const response=await fetch(url,opts);const data=await response.json().catch(()=>({}));if(!response.ok)throw Error(typeof data.error==='string'?data.error:'服务暂时不可用，请检查本地连接。');return data}
export const postOptions=body=>({method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
