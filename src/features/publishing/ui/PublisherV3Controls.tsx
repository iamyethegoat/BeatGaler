import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDismiss } from "../../../design-system/useDismiss";
import { PLAN_VARIABLES, PLAN_VARIABLE_PATTERN, tagList } from "../publishPlan";
import type { PlanVariable } from "../publishPlan";

export type IconName="back"|"prev"|"next"|"image"|"expand"|"close"|"check"|"down"|"clock"|"plus"|"chevron";
// One stroke system: 2px control glyphs, 1.5px pictograms, independent of rendered size.
export function Icon({name,size=20}:{name:IconName;size?:number}){
  const thin=name==="image"||name==="clock";
  const p={vectorEffect:"non-scaling-stroke"} as const;
  if(name==="chevron")return <svg width={size*.5} height={size*.8} viewBox="0 0 10 16" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path {...p} d="m2 2 6 6-6 6"/></svg>;
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={thin?1.5:2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    {name==="back" ? <path {...p} d="M19 12H5m6.5-6.5L5 12l6.5 6.5"/> : name==="prev" ? <path {...p} d="m15 5-7 7 7 7"/> : name==="next" ? <path {...p} d="m9 5 7 7-7 7"/> : name==="down" ? <path {...p} d="m5 8.5 7 7 7-7"/> : name==="image" ? <><rect {...p} x="3" y="3" width="18" height="18" rx="5"/><circle {...p} cx="9" cy="9" r="1.5"/><path {...p} d="m4 18 5-5 4 4 4-6 4 5"/></> : name==="expand" ? <path {...p} d="M9 4H4v5m11-5h5v5m0 6v5h-5m-6 0H4v-5"/> : name==="close" ? <path {...p} d="m6 6 12 12M18 6 6 18"/> : name==="plus" ? <path {...p} d="M12 6v12M6 12h12"/> : name==="clock" ? <><circle {...p} cx="12" cy="12" r="8.5"/><path {...p} d="M12 7v5l3 2"/></> : <path {...p} d="m5 12 5 5 9-10"/>}
  </svg>;
}
type TokenKey=PlanVariable;
const tokens=PLAN_VARIABLES;
function tokenNode(key:TokenKey):HTMLSpanElement{
  const node=document.createElement("span");
  node.className="pv3-variable-chip";
  node.dataset.variable=key;
  node.contentEditable="false";
  node.textContent=tokens.find(t=>t.key===key)!.label;
  node.title="Dynamic "+node.textContent+" · click to change";
  return node;
}
function renderTokens(root:HTMLElement,value:string){
  const fragment=document.createDocumentFragment();
  let from=0;
  for(const match of value.matchAll(PLAN_VARIABLE_PATTERN)){
    const at=match.index!;
    fragment.append(document.createTextNode(value.slice(from,at)),tokenNode(match[1] as TokenKey));
    from=at+match[0].length;
  }
  fragment.append(document.createTextNode(value.slice(from)));
  root.replaceChildren(fragment);
}
function readTokens(root:HTMLElement){
  const read=(node:Node):string=>{
    if(node.nodeType===Node.TEXT_NODE)return node.textContent??"";
    if(!(node instanceof HTMLElement))return "";
    if(node.dataset.variable&&tokens.some(t=>t.key===node.dataset.variable))return "{{"+node.dataset.variable+"}}";
    if(node.tagName==="BR")return "\n";
    return Array.from(node.childNodes).map(read).join("");
  };
  let out="";
  for(const child of Array.from(root.childNodes)){
    if(child instanceof HTMLElement&&["DIV","P"].includes(child.tagName)&&out&&!out.endsWith("\n"))out+="\n";
    out+=read(child);
  }
  return out;
}
export function FloatingMenu({anchor,children,close,label,wide=false,numeric=false}:{anchor:HTMLElement;children:ReactNode;close:()=>void;label:string;wide?:boolean;numeric?:boolean}){
  const box=useRef<HTMLDivElement>(null);
  const [position,setPosition]=useState({left:0,top:0,width:180,up:false,ready:false});
  useLayoutEffect(()=>{
    const update=()=>{
      const rect=anchor.getBoundingClientRect();
      const width=Math.min(window.innerWidth-24,Math.max(wide?232:112,rect.width));
      const up=window.innerHeight-rect.bottom<220&&rect.top>window.innerHeight-rect.bottom;
      setPosition({left:Math.max(12,Math.min(rect.left,window.innerWidth-width-12)),top:up?rect.top-8:rect.bottom+8,width,up,ready:true});
    };
    update();
    window.addEventListener("resize",update);
    window.addEventListener("scroll",update,true);
    return()=>{window.removeEventListener("resize",update);window.removeEventListener("scroll",update,true);};
  },[anchor,wide]);
  // Escape closes the menu alone, not the Publisher under it.
  useDismiss(true,close,{inside:()=>[box.current,anchor],first:true,onEscape:e=>{e.stopPropagation();anchor.focus();}});
  useLayoutEffect(()=>{const el=box.current,selected=el?.querySelector<HTMLElement>('[aria-pressed="true"]');if(el&&selected){el.scrollTop=Math.max(0,selected.offsetTop-el.clientHeight/2+selected.offsetHeight/2);}},[position.ready]);
  // Keep popovers in the native dialog top layer when the expanded editor is open.
  const host=anchor.closest("dialog")??document.body;
  return createPortal(<div ref={box} role="group" aria-label={label} className={"pv3-control-menu"+(position.up?" opens-up":"")+(numeric?" is-numeric":"")} style={{left:position.left,top:position.top,width:position.width,visibility:position.ready?"visible":"hidden"}}>{children}</div>,host);
}

export function TokenEditor({value,onChange,label,multiline=false,expanded=false,expand,examples}:{value:string;onChange:(v:string)=>void;label:string;multiline?:boolean;expanded?:boolean;expand?:()=>void;examples:Record<TokenKey,string>}){
  const id=useId();
  const editor=useRef<HTMLDivElement>(null);
  const variableButton=useRef<HTMLButtonElement>(null);
  const caret=useRef<Range|null>(null);
  const replacement=useRef<HTMLElement|null>(null);
  const [anchor,setAnchor]=useState<HTMLElement|null>(null);
  useLayoutEffect(()=>{
    const el=editor.current;if(!el)return;
    if(readTokens(el)!==value){renderTokens(el,value);caret.current=null;replacement.current=null;setAnchor(null);}
  },[value]);
  const remember=()=>{
    const el=editor.current;const sel=window.getSelection();
    if(el&&sel?.rangeCount&&el.contains(sel.getRangeAt(0).commonAncestorContainer))caret.current=sel.getRangeAt(0).cloneRange();
  };
  const update=()=>{if(editor.current)onChange(readTokens(editor.current));remember();};
  const insert=(node:Node)=>{
    const el=editor.current;if(!el)return;
    const sel=window.getSelection();
    let range=caret.current;
    if(!range||!el.contains(range.commonAncestorContainer)){range=document.createRange();range.selectNodeContents(el);range.collapse(false);}
    if(replacement.current&&el.contains(replacement.current)){range=document.createRange();range.selectNode(replacement.current);}
    range.deleteContents();
    const tail=document.createTextNode("");
    const fragment=document.createDocumentFragment();fragment.append(node,tail);
    range.insertNode(fragment);range.setStartAfter(tail);range.collapse(true);
    el.focus();sel?.removeAllRanges();sel?.addRange(range);
    replacement.current=null;caret.current=range.cloneRange();setAnchor(null);update();
  };
  const add=(key:TokenKey)=>insert(tokenNode(key));
  const remove=()=>{const node=replacement.current;if(node&&editor.current?.contains(node)){node.remove();replacement.current=null;setAnchor(null);update();}};
  const keyDown=(e:ReactKeyboardEvent<HTMLDivElement>)=>{
    if(e.key==="Enter"){e.preventDefault();if(multiline){remember();insert(document.createTextNode("\n"));}}
  };
  return <div className={"pv3-token-field "+(multiline?"is-multiline":"")+(expanded?" is-expanded":"")}>
    <div className="pv3-token-label"><label id={id} onClick={()=>editor.current?.focus()}>{label}</label><span className="pv3-token-actions">{expand&&<button type="button" className="pv3-ghost pv3-token-expand" title="Expand description" aria-label="Expand description" onClick={expand}><Icon name="expand" size={16}/></button>}<button type="button" ref={variableButton} className="pv3-ghost pv3-variable-add" aria-expanded={anchor===variableButton.current&&!!anchor} onPointerDown={e=>{remember();e.preventDefault();}} onClick={()=>{replacement.current=null;setAnchor(a=>a===variableButton.current?null:variableButton.current);}}><Icon name="plus" size={12}/>Variable</button></span></div>
    <div className="pv3-token-shell">
      <div ref={editor} className="pv3-token-editor" contentEditable suppressContentEditableWarning role="textbox" aria-labelledby={id} aria-multiline={multiline} spellCheck={false} onInput={update} onKeyUp={remember} onMouseUp={remember} onBlur={remember} onKeyDown={keyDown} onPaste={e=>{e.preventDefault();remember();const text=e.clipboardData.getData("text/plain");insert(document.createTextNode(multiline?text:text.replace(/[\r\n]+/g," ")));}} onClick={e=>{const chip=(e.target as HTMLElement).closest<HTMLElement>("[data-variable]");if(chip){replacement.current=chip;setAnchor(chip);}}}/>
    </div>
    {anchor&&<FloatingMenu anchor={anchor} close={()=>setAnchor(null)} label="Insert dynamic variable" wide>{tokens.map(t=><button key={t.key} type="button" onPointerDown={e=>e.preventDefault()} onClick={()=>add(t.key)}><strong>{t.label}</strong><small>{examples[t.key]}</small></button>)}{replacement.current&&<button type="button" onPointerDown={e=>e.preventDefault()} onClick={remove}>Remove variable</button>}</FloatingMenu>}
  </div>;
}

export function WheelPart({label,value,options,onChange,wrap=true}:{label:string;value:string;options:readonly string[];onChange:(v:string)=>void;wrap?:boolean}){
  const ref=useRef<HTMLButtonElement>(null);
  const [open,setOpen]=useState(false);
  const last=useRef(0);
  const delta=useRef(0);
  const move=(direction:number)=>{
    const index=options.indexOf(value);
    const next=wrap?(Math.max(0,index)+direction+options.length)%options.length:Math.max(0,Math.min(options.length-1,Math.max(0,index)+direction));
    if(options[next]!==value)onChange(options[next]);
  };
  useEffect(()=>{
    const el=ref.current;if(!el)return;
    const wheel=(e:WheelEvent)=>{
      if(Math.abs(e.deltaY)<Math.abs(e.deltaX))return;
      const at=options.indexOf(value);
      if(!wrap&&((e.deltaY<0&&at<=0)||(e.deltaY>0&&at>=options.length-1)))return;
      e.preventDefault();
      delta.current+=e.deltaY;
      const now=performance.now();
      if(Math.abs(delta.current)<12||now-last.current<110)return;
      move(delta.current>0?1:-1);delta.current=0;last.current=now;
    };
    el.addEventListener("wheel",wheel,{passive:false});
    return()=>el.removeEventListener("wheel",wheel);
  },[value,options,onChange,wrap]);
  return <><button ref={ref} type="button" className="pv3-wheel-part" aria-label={label+": "+value} aria-expanded={open} onClick={()=>setOpen(v=>!v)} onKeyDown={e=>{if(e.key==="ArrowUp"||e.key==="ArrowDown"){e.preventDefault();move(e.key==="ArrowUp"?-1:1);}}}>{value}</button>{open&&ref.current&&<FloatingMenu anchor={ref.current} close={()=>setOpen(false)} label={"Select "+label} numeric>{options.map(o=><button type="button" key={o} aria-pressed={o===value} onClick={()=>{onChange(o);setOpen(false);ref.current?.focus();}}>{o}</button>)}</FloatingMenu>}</>;
}
const months=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
const hours=Array.from({length:12},(_,i)=>String(i+1));
const minutes=["00","15","30","45"];
const periods=["AM","PM"];
const two=(n:number)=>String(n).padStart(2,"0");
const daysIn=(y:number,m:number)=>new Date(Date.UTC(y,m,0)).getUTCDate();

export function DateParts({value,onChange}:{value:string;onChange:(s:string)=>void}){
  const [y,m,d]=value.split("-").map(Number);
  const change=(year:number,month:number,day:number)=>onChange(year+"-"+two(month)+"-"+two(Math.max(1,Math.min(day,daysIn(year,month)))));
  const days=Array.from({length:daysIn(y,m)},(_,i)=>String(i+1));
  const low=Math.min(2026,y-5),high=Math.max(2036,y+5);
  const years=Array.from({length:high-low+1},(_,i)=>String(low+i));
  return <div className="pv3-wheel-field" role="group" aria-label="Publish date"><WheelPart label="Day" value={String(d)} options={days} onChange={v=>change(y,m,Number(v))}/><WheelPart label="Month" value={months[m-1]} options={months} onChange={v=>change(y,months.indexOf(v)+1,d)}/><WheelPart label="Year" value={String(y)} options={years} onChange={v=>change(Number(v),m,d)}/></div>;
}
export function TimeParts({value,onChange}:{value:string;onChange:(s:string)=>void}){
  const [h,m]=value.split(":").map(Number);
  const hour=h%12||12,period=h<12?"AM":"PM";
  const change=(hour12:number,minute:number,meridiem:string)=>onChange(two(hour12%12+(meridiem==="PM"?12:0))+":"+two(minute));
  return <div className="pv3-wheel-field pv3-time-field" role="group" aria-label="Publish time"><WheelPart label="Hour" value={String(hour)} options={hours} onChange={v=>change(Number(v),m,period)}/><span className="pv3-wheel-sep">:</span><WheelPart label="Minutes" value={two(m)} options={minutes} onChange={v=>change(hour,Number(v),period)}/><WheelPart label="AM or PM" value={period} options={periods} onChange={v=>change(hour,m,v)}/></div>;
}

export function TagEditor({value,onChange}:{value:string;onChange:(v:string)=>void}){
  const [draft,setDraft]=useState("");
  const input=useRef<HTMLInputElement>(null);
  const tags=tagList(value);
  const append=(raw:string)=>{
    const result=[...tags],seen=new Set(tags.map(t=>t.toLowerCase()));
    for(const tag of tagList(raw)){if(!seen.has(tag.toLowerCase())){result.push(tag);seen.add(tag.toLowerCase());}}
    onChange(result.join(", "));setDraft("");
  };
  return <div className="pv3-input-label"><span>Tags</span><div className="pv3-tags-field" onClick={()=>input.current?.focus()}>
    {tags.map((tag,i)=><span className="pv3-tag-chip" key={tag+"-"+i}>{tag}<button type="button" className="pv3-tag-remove" aria-label={"Remove "+tag} onPointerDown={e=>e.preventDefault()} onClick={e=>{e.stopPropagation();onChange(tags.filter((_,j)=>i!==j).join(", "));}}><svg width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true"><path vectorEffect="non-scaling-stroke" d="M2.5 2.5l7 7M9.5 2.5l-7 7"/></svg></button></span>)}
    <input ref={input} aria-label="Add tags" placeholder={tags.length?"":"Add tags"} value={draft} onChange={e=>{const text=e.target.value;if(text.includes(",")){const parts=text.split(",");const rest=parts.pop()??"";append(parts.join(","));setDraft(rest);}else setDraft(text);}} onPaste={e=>{const text=e.clipboardData.getData("text/plain");if(/[,\n\r]/.test(text)){e.preventDefault();append(draft+text);}}} onBlur={()=>{if(draft.trim())append(draft);}} onKeyDown={e=>{if(e.key==="Enter"||e.key===","){e.preventDefault();if(draft.trim())append(draft);}else if(e.key==="Backspace"&&!draft&&tags.length){e.preventDefault();onChange(tags.slice(0,-1).join(", "));}}}/>
  </div></div>;
}
