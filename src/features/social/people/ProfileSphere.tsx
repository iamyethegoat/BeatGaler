// Studio’s rotating sphere, with a stable layout for small groups.
import {useLayoutEffect,useRef} from "react";
import type {PointerEvent as ReactPointerEvent} from "react";
import {Avatar} from "./peopleData";
import type {Person} from "./peopleData";
import {dragRotation,fibonacci,projectSphere,IDENTITY} from "./sphereMath";
import type {Q} from "./sphereMath";

export default function ProfileSphere({people,paused,now,onOpen}:{people:Person[];paused:boolean;now:number;onOpen:(person:Person,node:HTMLElement)=>void}){
 const host=useRef<HTMLDivElement>(null),nodes=useRef(new Map<string,HTMLButtonElement>()),orientation=useRef<Q>(dragRotation(IDENTITY,Math.PI/12,-Math.PI/12)),velocity=useRef({x:0,y:0}),blocked=useRef(paused),redraw=useRef(()=>{}),wake=useRef(()=>{});
 const gesture=useRef<{id:number;x:number;y:number;startX:number;startY:number;t:number;dragged:boolean}|null>(null),suppress=useRef(false);
 const still = people.length <= 5;
 const keys=people.map(p=>p.username).join("|");
 useLayoutEffect(()=>{blocked.current=paused;wake.current()},[paused]);
 useLayoutEffect(()=>{
  const el=host.current;if(!el || still)return;
  const ids=keys?keys.split("|"):[],points=fibonacci(ids.length);
  let frame=0,last=0,w=0,h=0;
  const media=matchMedia("(prefers-reduced-motion: reduce)");
  const paint=()=>{
   const size=Math.min(w,h),radius=Math.max(35,size*.5-size*.12-24),baseSize=size*.12;
   const positions=projectSphere(points,orientation.current,radius,baseSize);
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
  const size=()=>{w=el.clientWidth;h=el.clientHeight;const baseSize=Math.min(w,h)*.12;for(const node of nodes.current.values()){node.style.width=baseSize+"px";node.style.height=baseSize+"px"}paint()};size();const ro=new ResizeObserver(size);ro.observe(el);
  document.addEventListener("visibilitychange",run);media.addEventListener("change",run);run();
  return()=>{stop();gesture.current=null;velocity.current={x:0,y:0};ro.disconnect();document.removeEventListener("visibilitychange",run);media.removeEventListener("change",run);redraw.current=()=>{};wake.current=()=>{}};
 },[keys, still]);
 const down=(e:ReactPointerEvent<HTMLDivElement>)=>{if(still||paused||e.button!==0||gesture.current)return;gesture.current={id:e.pointerId,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,t:e.timeStamp,dragged:false};suppress.current=false;velocity.current={x:0,y:0};wake.current()};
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
 return <div ref={host} className="lab-people-canvas lab-people-sphere" data-paused={paused} data-still={still || undefined} aria-label={still ? "People" : "Rotating people sphere"} onPointerDown={down} onPointerMove={move} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end} onPointerLeave={e=>{if(gesture.current&&!gesture.current.dragged)end(e)}}>
 {people.map(p=><button key={`${still}:${p.username}`} ref={node=>{if(node)nodes.current.set(p.username,node);else nodes.current.delete(p.username)}} className="lab-people-orb" data-person={p.username} aria-label={p.username+(p.relationship==="friend"?", friend":"")} onClick={e=>{if(!still && suppress.current){suppress.current=false;return}onOpen(p,e.currentTarget)}} onContextMenu={e=>{e.preventDefault();onOpen(p,e.currentTarget)}}>{p.expiresAt>now&&p.message&&<span className="lab-person-status">{p.message}</span>}<Avatar src={p.avatar} name={p.username} friend={p.relationship==="friend"}/></button>)}
 </div>
}
