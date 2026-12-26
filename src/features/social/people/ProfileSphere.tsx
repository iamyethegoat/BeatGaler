// Studio’s rotating sphere; a few people turn in a ring instead, where nobody hides behind.
// Under each picture: the name, the number and the line.
import {useLayoutEffect,useRef} from "react";
import type {PointerEvent as ReactPointerEvent} from "react";
import type {Person} from "./peopleData";
import {UserFace} from "../UserFace";
import {dragRotation,fibonacci,projectRing,projectSphere,ring,IDENTITY} from "./sphereMath";
import { memberName } from "../../profile/memberName";
import type {Q} from "./sphereMath";

const RING_MAX=8;

export default function ProfileSphere({people,paused,now,onOpen}:{people:Person[];paused:boolean;now:number;onOpen:(person:Person,node:HTMLElement)=>void}){
 const host=useRef<HTMLDivElement>(null),nodes=useRef(new Map<string,HTMLButtonElement>()),orientation=useRef<Q>(dragRotation(IDENTITY,Math.PI/12,-Math.PI/12)),velocity=useRef({x:0,y:0}),blocked=useRef(paused),redraw=useRef(()=>{}),wake=useRef(()=>{});
 const gesture=useRef<{id:number;x:number;y:number;startX:number;startY:number;t:number;dragged:boolean}|null>(null),suppress=useRef(false);
 const few=people.length<=RING_MAX;
 const keys=people.map(p=>p.username).join("|");
 useLayoutEffect(()=>{blocked.current=paused;wake.current()},[paused]);
 useLayoutEffect(()=>{
  const el=host.current;if(!el)return;
  const ids=keys?keys.split("|"):[],points=few?ring(ids.length):fibonacci(ids.length);
  let frame=0,last=0,w=0,h=0;
  if(few)orientation.current=IDENTITY;
  const media=matchMedia("(prefers-reduced-motion: reduce)");
  const orb=()=>Math.min(w,h)*(few?.2:.15);
  const paint=()=>{
   const baseSize=orb(),radius=Math.max(35,Math.min(w,h)*.42-baseSize/2);
   const positions=few?projectRing(points,orientation.current,Math.min(360,w/2-baseSize/2-36),Math.min(150,h/2-baseSize/2-50))
    :projectSphere(points,orientation.current,radius,baseSize,Math.max(1,Math.min(1.8,(w/2-90)/radius)));
   positions.forEach((p,i)=>{
    const node=nodes.current.get(ids[i]);if(!node)return;
    
    node.style.transform="translate3d("+(w/2+p.x-baseSize/2)+"px,"+(h/2+p.y-baseSize/2)+"px,0) scale("+p.scale+")";
    node.style.setProperty("--orb-scale",String(p.scale));node.style.zIndex=String(Math.round(1000+p.z));node.style.opacity=String(p.opacity);
    node.style.visibility=p.visible?"visible":"hidden";node.style.pointerEvents=p.opacity>.4?"auto":"none";node.tabIndex=p.opacity>.4?0:-1;
   });
  };
  redraw.current=paint;
  const stop=()=>{if(frame)cancelAnimationFrame(frame);frame=0;last=0};
  const tick=(t:number)=>{
   frame=0;const dt=last?Math.min(.05,(t-last)/1000):1/60;last=t;
   if(blocked.current||document.hidden||media.matches||gesture.current){last=0;return}
   const v=velocity.current;
   // Original autoRotateSpeed=.3 degrees/frame; momentumDecay=.95.
   orientation.current=dragRotation(orientation.current,(v.x+.3*Math.PI/180*60)*dt,v.y*dt);
   const decay=Math.pow(.95,dt*60);v.x*=decay;v.y*=decay;
   if(Math.hypot(v.x,v.y)<.008)velocity.current={x:0,y:0};
   paint();frame=requestAnimationFrame(tick);
  };
  const run=()=>{stop();if(!blocked.current&&!document.hidden&&!media.matches&&!gesture.current&&ids.length>0)frame=requestAnimationFrame(tick)};
  wake.current=run;
  const size=()=>{w=el.clientWidth;h=el.clientHeight;const baseSize=orb();for(const node of nodes.current.values()){node.style.width=baseSize+"px";node.style.height=baseSize+"px"}paint()};size();const ro=new ResizeObserver(size);ro.observe(el);
  document.addEventListener("visibilitychange",run);media.addEventListener("change",run);run();
  return()=>{stop();gesture.current=null;velocity.current={x:0,y:0};ro.disconnect();document.removeEventListener("visibilitychange",run);media.removeEventListener("change",run);redraw.current=()=>{};wake.current=()=>{}};
 },[keys,few]);
 const down=(e:ReactPointerEvent<HTMLDivElement>)=>{if(paused||e.button!==0||gesture.current)return;gesture.current={id:e.pointerId,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,t:e.timeStamp,dragged:false};suppress.current=false;velocity.current={x:0,y:0};wake.current()};
 const move=(e:ReactPointerEvent<HTMLDivElement>)=>{
  const g=gesture.current;if(!g||g.id!==e.pointerId||paused)return;
  if(!g.dragged&&Math.hypot(e.clientX-g.startX,e.clientY-g.startY)<5)return;
  if(!g.dragged){g.dragged=true;e.currentTarget.setPointerCapture(e.pointerId);suppress.current=true}
  const sensitivity=.5*Math.PI/180,dx=Math.max(-5*Math.PI/180,Math.min(5*Math.PI/180,(e.clientX-g.x)*sensitivity)),dy=Math.max(-5*Math.PI/180,Math.min(5*Math.PI/180,(e.clientY-g.y)*sensitivity)),dt=Math.max(.008,(e.timeStamp-g.t)/1000);
  orientation.current=dragRotation(orientation.current,dx,dy);
  const cap=(n:number)=>Math.max(-5*Math.PI/180*60,Math.min(5*Math.PI/180*60,n));velocity.current={x:cap(dx/dt),y:cap(dy/dt)};
  g.x=e.clientX;g.y=e.clientY;g.t=e.timeStamp;redraw.current();
 };
 const end=(e:ReactPointerEvent<HTMLDivElement>)=>{const g=gesture.current;if(!g||g.id!==e.pointerId)return;gesture.current=null;if(!g.dragged||e.type==="pointercancel"||e.timeStamp-g.t>100)velocity.current={x:0,y:0};if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);wake.current()};
 return <div ref={host} className="lab-people-canvas lab-people-sphere" data-paused={paused} data-few={few||undefined} aria-label="People" onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onPointerLeave={e=>{if(gesture.current&&!gesture.current.dragged)end(e)}}>
 {people.map(p=><button key={p.username} ref={node=>{if(node)nodes.current.set(p.username,node);else nodes.current.delete(p.username)}} className="lab-people-orb" data-person={p.username} aria-label={[memberName(p.username,p.number),p.number!=null&&`#${p.number}`,p.line,p.friend&&"friend"].filter(Boolean).join(", ")} onClick={e=>{if(suppress.current){suppress.current=false;return}onOpen(p,e.currentTarget)}} onContextMenu={e=>{e.preventDefault();onOpen(p,e.currentTarget)}}>{p.expiresAt>now&&p.message&&<span className="lab-person-status">{p.message}</span>}<span className={"lab-person-avatar"+(p.friend?" is-friend":"")}><UserFace userId={p.userId} size={96}/></span>
  <span className="lab-person-label"><b>{memberName(p.username,p.number)}{p.number!=null&&<i> #{p.number}</i>}</b>{p.line&&<small>{p.line}</small>}</span></button>)}
 </div>
}
