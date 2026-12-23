// The shaders of everything people built: buildings, their shadows, fields, roads and smoke.
// They take the same sun, shadow, haze and night as the ground (see `LIT` in shaders.ts).
import { COMMON, LIT } from './shaders.js'

/** What a wall or a roof is made of. The numbers are read by `BUILD_FS`. */
export const WALL = { lime: 0, stone: 1, log: 2, half: 3, ashlar: 4, white: 5, brick: 6, rock: 7, beam: 8, fire: 9, earth: 10, wash: 11, plaster: 12, plank: 13, post: 14, red: 15 } as const
export const ROOF = { tile: 0, slate: 1, thatch: 2, shingle: 3, lead: 4, open: 5, fire: 6, stone: 7, terrace: 8, lime: 9, glaze: 10, swept: 11, turf: 12, board: 13 } as const

/** Colours seen from too far off to tell a tile or a board, and the weather. Shared, so that a country
 *  keeps its colours from close by to the edge of the map. */
const TINT = `
/* How much of a pixel of width w a stripe takes that fills \`on\` of every \`every\`. */
float stripe(float x,float every,float on,float w){ float f=fract(x/every), e=clamp(w/every,.02,1.); return mix(smoothstep(0.,e,f)*(1.-smoothstep(on/every,on/every+e,f)),on/every,smoothstep(.35,.9,w/every)); }
vec3 roofOf(float m,float r){ return m<.5?mix(vec3(.42,.175,.095),vec3(.36,.20,.12),r):m<1.5?vec3(.16,.165,.185):m<2.5?vec3(.27,.22,.14):m<3.5?vec3(.17,.125,.09):m<7.5?vec3(.36,.33,.28):m<8.5?mix(vec3(.50,.315,.19),vec3(.56,.40,.27),r):m<9.5?(r>.88?vec3(.06,.19,.44):vec3(.72,.71,.68)):m<10.5?vec3(.06,.19,.44):m<11.5?mix(vec3(.095,.115,.125),vec3(.10,.17,.15),r):m<12.5?vec3(.16,.21,.07):vec3(.085,.07,.06); }
vec3 paint(float r){ return r<.42?vec3(.29,.066,.044):r<.60?vec3(.53,.365,.130):r<.76?vec3(.66,.65,.61):r<.90?vec3(.20,.29,.35):vec3(.15,.22,.15); }
vec3 render(float r){ return r<.30?vec3(.66,.455,.215):r<.52?vec3(.64,.385,.275):r<.76?vec3(.70,.60,.43):r<.90?vec3(.60,.30,.18):vec3(.50,.50,.36); }
vec3 wallOf(float m,float r){ return m<.5?render(r):m<7.5?vec3(.56,.51,.43):m<8.5?vec3(.52,.32,.19):m<10.5?vec3(.74,.73,.70):m<11.5?vec3(.62,.59,.53):paint(r); }
/* The crops of each way of living: at rest, and where someone has been lately. */
void crops(float c,float r,out vec3 rest,out vec3 fresh){
  rest=r<.4?vec3(.46,.335,.130):r<.7?vec3(.375,.290,.135):vec3(.300,.225,.115); fresh=r<.45?vec3(.105,.185,.040):r<.8?vec3(.165,.215,.055):vec3(.070,.140,.038);
  if(c>4.5){ rest=r<.6?vec3(.33,.265,.115):vec3(.255,.215,.120); fresh=r<.6?vec3(.085,.170,.055):vec3(.150,.205,.045); }
  else if(c>3.5){ rest=r<.5?vec3(.35,.235,.140):vec3(.29,.215,.145); fresh=r<.35?vec3(.250,.062,.050):r<.7?vec3(.095,.165,.038):vec3(.37,.245,.060); }
  else if(c>2.5){ rest=r<.5?vec3(.34,.285,.195):vec3(.29,.245,.160); fresh=r<.6?vec3(.235,.225,.120):vec3(.25,.23,.105); }
  else if(c>1.5){ rest=r<.5?vec3(.285,.205,.130):vec3(.27,.23,.17); fresh=r<.40?vec3(.165,.110,.265):r<.72?vec3(.085,.140,.038):vec3(.40,.275,.045); }
  else if(c>.5){ rest=r<.5?vec3(.33,.285,.155):vec3(.24,.235,.105); fresh=r<.38?vec3(.42,.355,.055):vec3(.090,.170,.045); }
}
/* How much snow lies on a roof that faces n. Houses are warm: it is white only while it is cold. */
float snowOn(vec3 p,vec3 n,float a,float b){ return smoothstep(1.,-3.,airAt(latAt(p.z),p.y)+(a-.5)*5.)*smoothstep(.40,.66,n.y+(b-.5)*.3); }
`

/** The most one side of a part may measure, world units: sizes travel as fractions of it. */
export const SPAN = 2

const PART = `
layout(location=0) in vec4 aV; // block: sides, level, face · drum: angle, -, level, face
layout(location=1) in vec3 iP; layout(location=2) in vec4 iD; layout(location=3) in vec2 iT; layout(location=4) in vec4 iA; layout(location=5) in vec4 iB;
/* One part of a building in world space: a block under a gabled, hipped or flat roof, or a drum under a cone or a dome. */
void part(out vec3 p,out vec3 n,out vec2 at,out vec4 wide,out float face){
  vec4 D=iD*${SPAN.toFixed(1)}; float yaw=iT.x*6.2831853, sink=iT.y*.5; float hip=iA.x, ov=iA.y*.05; int lv=int(aV.z+.5); face=aV.w; vec3 q;
  if(face<9.5){ vec2 h=D.xy*.5; float R=D.w, sl=R/max(h.y,1e-4);
    if(lv==0) q=vec3(aV.x*h.x,-sink,aV.y*h.y); else if(lv==1) q=vec3(aV.x*h.x,D.z,aV.y*h.y);
    else if(lv==2) q=vec3(aV.x*(h.x+ov),D.z-ov*sl,aV.y*(h.y+ov)); else if(lv==4) q=vec3(aV.x*(h.x+ov),D.z-ov*sl-.0045,aV.y*(h.y+ov));
    else { float rx=h.x+ov-hip*min(h.x+ov,h.y+ov); q=vec3(aV.x*(lv==6?h.x:rx),D.z+R-(lv==5?.0045:0.),0.); }
    if(hip>.01){ if(lv==6) q=vec3(aV.x*h.x,D.z,0.); else if(face>7.5&&aV.y==0.) q=vec3(aV.x*(h.x+ov),D.z-ov*sl-(lv==5?.0045:0.),0.); }
    if(lv==2||lv==4) q.y+=iB.w*.02*max(0.,abs(aV.x*aV.y)*2.5-1.5);
    if(hip<.01&&face>5.5&&face<7.5) q=vec3(0.,D.z,0.);
    float s=face==0.||face==6.||face==2.||face==4.?1.:-1.;
    if(face<1.5){ n=vec3(s,0.,0.); at=vec2(q.z,q.y); wide=vec4(h.y,D.z,h.x,R); }
    else if(face<3.5){ n=vec3(0.,0.,s); at=vec2(q.x,q.y); wide=vec4(h.x,D.z,h.y,R); }
    else if(face<5.5){ n=normalize(vec3(0.,h.y+1e-4,s*R)); at=vec2(q.x,(D.z+R-q.y)*sqrt(1.+1./max(sl*sl,1e-3))); if(R<1e-3) at.y=q.z; wide=vec4(h.x,length(vec2(h.y,R)),h.y,R); }
    else if(face<7.5){ n=normalize(vec3(s*R,max(hip,.05)*h.y,0.)); at=vec2(q.z,(D.z+R-q.y)*1.3); wide=vec4(h.y,length(vec2(h.y,R)),h.x,R); }
    else { n=vec3(0.,0.,aV.y); at=vec2(0.); wide=vec4(1.); }
  } else { float a=aV.x*6.2831853; vec2 c=vec2(cos(a),sin(a)); float r0=D.x*.5,r1=D.y*.5,sl=D.w/max(r1,1e-4),R=D.w; bool dome=iB.w>.5;
    vec2 k=lv==2?vec2(1.,0.):lv==4?vec2(0.,1.):dome?vec2(.76,.70):vec2(.5,.5); // how far out and how far up the roof
    if(lv==0) q=vec3(c.x*r0,-sink,c.y*r0); else if(lv==1) q=vec3(c.x*r1,D.z,c.y*r1); else { float e=dome?0.:ov*sl; q=vec3(c.x*(r1+ov)*k.x,D.z-e+(R+e)*k.y,c.y*(r1+ov)*k.x); }
    if(face<10.5){ n=normalize(vec3(c.x,(r0-r1)/max(D.z,1e-3),c.y)); at=vec2(aV.x*3.1416*(r0+r1),q.y); wide=vec4(3.1416*(r0+r1),D.z,r0,D.w); }
    else { n=normalize(dome?vec3(c.x*k.x*R,k.y*r1+1e-4,c.y*k.x*R):vec3(c.x*R,r1+1e-3,c.y*R)); at=vec2(aV.x*6.2832*r1,dome?1.45*r1*(1.-k.y*.8):(D.z+R-q.y)*sqrt(1.+1./max(sl*sl,1e-3))); wide=vec4(6.2832*r1,length(vec2(r1,R)),r1,R); } }
  float c=cos(yaw), s=sin(yaw); p=iP+vec3(s*q.x+c*q.z,q.y,-c*q.x+s*q.z); n=vec3(s*n.x+c*n.z,n.y,-c*n.x+s*n.z); }
`
export const BUILD_VS =
  COMMON +
  PART +
  `
uniform mat4 uVP; out vec3 vP; out vec3 vN; out vec2 vA; flat out vec4 vW,vM,vB; flat out float vF;
void main(){ part(vP,vN,vA,vW,vF); vM=iA; vB=iB; gl_Position=uVP*vec4(vP,1.); }`

export const BUILD_FS =
  COMMON +
  LIT +
  TINT +
  `
in vec3 vP; in vec3 vN; in vec2 vA; flat in vec4 vW,vM,vB; flat in float vF; out vec4 o;
void main(){ vec3 L=lightAt(vP.z);
  float px=distance(uEye,vP)*uPix, seed=vB.x, r1=fract(seed*17.31), r2=fract(seed*41.7), r3=fract(seed*73.9); vec2 uv=toUV(vP.xz); vec3 N=normalize(vN), V=normalize(uEye-vP);
  vec4 gr=texture(uNo,vec2(vA.x+seed*7.,vA.y)*9.), gs=texture(uNo,vP.xz*1.7+vP.y); bool roof=vF>3.5&&vF<7.5||vF>10.5; float glow=0.; vec3 alb, lamp=vec3(1.,.60,.24);
  if(vF>7.5&&vF<9.5) alb=vec3(.10,.075,.055);
  else if(roof){ int m=int(vM.w*255.+.5); float d=vA.y;
    float course=stripe(d+gr.r*.0016,.0075,.0052,px), cut=stripe(vA.x+floor(d/.0075)*.0041,.0075,.0062,px);
    if(m==0){ alb=mix(mix(vec3(.42,.165,.085),vec3(.36,.20,.12),r1),vec3(.27,.115,.07),r2*.7); alb*=.62+.30*course+.14*cut+.35*(gr.g-.4); alb=mix(alb,vec3(.20,.19,.10),smoothstep(.55,.8,gs.r)*.5); }
    else if(m==1){ alb=mix(vec3(.105,.115,.135),vec3(.155,.145,.150),r1); alb*=.70+.25*course+.15*cut+.35*(gr.g-.4); }
    else if(m==2){ alb=mix(vec3(.34,.265,.150),vec3(.215,.185,.135),r1); alb*=.55+.9*gr.g; }
    else if(m==3){ alb=mix(vec3(.175,.125,.085),vec3(.135,.120,.105),r1); alb*=.55+.40*course+.15*cut+.3*(gr.b-.4); }
    else if(m==4) alb=mix(vec3(.15,.25,.215),vec3(.18,.19,.20),r1)*(.8+.4*gr.r);
    else if(m==5){ vec2 e=vec2(vW.x-abs(vA.x),vF<9.5?vW.z-abs(vA.y):vA.y); float rim=min(e.x,e.y); // no roof: the tops of the walls, and grass in the dark between them
      alb=mix(vec3(.050,.055,.030)*(.5+gs.g),vec3(.33,.30,.26)*(.7+.6*gr.r),1.-smoothstep(.0055,.0055+max(px,.001),rim)); }
    else if(m==6){ alb=vec3(.3,.1,.03); glow=3.2*(.7+.6*gr.r); lamp=vec3(1.,.42,.10); }
    else if(m==7) alb=vec3(.36,.33,.28)*(.75+.5*gr.r);
    else if(m==8||m==9){ // a flat roof with a wall round it: sat on, slept on, swept
      bool flat_=vF<7.5&&vW.w<.001; vec2 e=vec2(vW.x-abs(vA.x),vW.z-abs(vA.y)); float rim=flat_?min(e.x,e.y):1., w=max(px,.0006);
      alb=m==8?mix(vec3(.55,.335,.195),vec3(.60,.42,.28),r1)*(.76+.42*gr.g):vec3(.74,.73,.70)*(.88+.2*gr.r);
      if(flat_){ alb*=mix(1.,m==8?.80:.86,smoothstep(.0036-w,.0036+w,rim)); alb*=1.-.42*smoothstep(.0034,.0040,rim)*smoothstep(.0105,.0040,rim)*min(1.,.006/px);
        if(r2<.5){ vec2 t=vA-vec2((r1-.5)*vW.x,(r3-.5)*vW.z); float rug=(1.-smoothstep(.0045,.0045+w,abs(t.x)))*(1.-smoothstep(.0068,.0068+w,abs(t.y))); alb=mix(alb,(r3<.5?vec3(.46,.07,.05):vec3(.05,.24,.30))*(.7+.6*stripe(t.y,.0034,.0017,px)),rug*step(.018,vW.x)*min(1.,.012/px)); } } }
    else if(m==10){ alb=mix(vec3(.035,.150,.420),vec3(.050,.205,.460),r1)*(.86+.28*gr.r); vec3 H=normalize(L+V); glow=pow(max(dot(N,H),0.),60.)*.55*max(L.y,0.)*(1.-uNight); lamp=uSunCol*.4; }
    else if(m==11){ // round tiles in ribs from ridge to eave, and a pale ridge
      float rib=stripe(vA.x,.0062,.0036,px); alb=r2<.72?mix(vec3(.080,.092,.105),vec3(.115,.118,.120),r1):vec3(.052,.150,.118); alb*=.55+.75*rib+.12*course+.3*(gr.g-.4); float ridge=1.-smoothstep(.0030,.0030+max(px,.0006),d); alb=mix(alb,vec3(.30,.30,.29),ridge*.8);
      if(vF<5.5) alb=mix(alb,vec3(.22,.21,.185),smoothstep(.0030,.0018,vW.y*(1.+vM.y*.05/max(vW.z,.004))-d)*.7); }
    else if(m==12){ alb=mix(vec3(.070,.105,.030),vec3(.120,.130,.048),gs.g)*(.50+.95*gr.g); alb=mix(alb,r2<.5?vec3(.62,.52,.10):vec3(.60,.56,.60),smoothstep(.80,.86,gr.b)*.5*min(1.,.0015/px)); }
    else { alb=mix(vec3(.080,.062,.050),vec3(.120,.080,.055),r1)*(.62+.55*stripe(vA.x,.0052,.0042,px)+.18*course)*(.75+.5*gr.g); }
    float snow=snowOn(vP,N,gs.r,gr.g); alb=mix(alb,SNOW*1.05,snow);
  } else { int m=int(vM.z*255.+.5); float y=vA.y, half_=vW.x, side=half_-abs(vA.x); bool drum=vF>9.5; if(drum) side=1.;
    float joint=stripe(y+gr.r*.002,.0068,.0056,px)*stripe(vA.x+floor(y/.0068)*.0047,.0115,.0102,px); vec3 st=mix(vec3(.31,.275,.225),vec3(.255,.245,.235),r1);
    if(m==0){ alb=r2<.45?vec3(.62,.565,.465):r2<.65?vec3(.60,.475,.310):r2<.8?vec3(.56,.415,.325):r2<.9?vec3(.60,.60,.57):vec3(.47,.48,.47); alb*=.80+.32*gr.r; alb=mix(alb,st*(.6+.5*joint),smoothstep(.009,.004,y)*.8); }
    else if(m==1) alb=st*(.55+.55*joint)*(.72+.6*gr.g);
    else if(m==2){ alb=mix(vec3(.225,.125,.062),vec3(.155,.098,.062),r1)*(.62+.45*stripe(y,.0055,.0044,px))*(.75+.5*gr.g); if(y<vW.y*.36) alb=vec3(.50,.47,.42)*(.75+.3*gr.r)*(.8+.2*joint); }
    else if(m==3){ alb=vec3(.60,.545,.44)*(.82+.3*gr.r); float bm=max(stripe(vA.x+.0011,.0155,.0026,px),max(stripe(y-.0195,.021,.0026,px),stripe(vA.x+y*(r1<.5?1.:-1.),.0465,.0024,px)*step(.02,y))); alb=mix(alb,vec3(.095,.062,.042),bm); }
    else if(m==4) alb=mix(vec3(.50,.445,.345),vec3(.46,.44,.40),r1)*(.70+.34*joint)*(.82+.36*gr.g);
    else if(m==5){ alb=vec3(.70,.69,.66)*(.85+.25*gr.r); if(fract(y/vW.y*2.5)>.5&&y<vW.y&&drum) alb=vec3(.50,.085,.060)*(.85+.3*gr.r); }
    else if(m==6) alb=mix(vec3(.34,.145,.090),vec3(.26,.125,.090),r1)*(.62+.5*joint)*(.75+.5*gr.g);
    else if(m==7) alb=vec3(.27,.265,.25)*(.6+.8*gr.g);
    else if(m==8) alb=vec3(.46,.315,.165)*(.75+.5*gr.g);
    else if(m==9){ alb=vec3(.3,.1,.03); glow=5.; lamp=vec3(1.,.50,.16); }
    else if(m==10){ // sun-dried brick, smoothed by hand; the roof's beams come through under the parapet
      alb=mix(vec3(.50,.285,.160),vec3(.58,.385,.245),r1)*(.74+.30*gr.g+.22*gs.r); alb*=1.-.10*stripe(y+gr.r*.004,.0105,.0016,px);
      if(!drum){ float at=vW.y-.0072; vec2 b=vec2((fract(vA.x/.0096)-.5)*.0096,y-at); float e=max(px*.7,.0004); alb=mix(alb,vec3(.085,.050,.030),(1.-smoothstep(.0013-e,.0013+e,length(b)))*step(.004,side)*min(1.,.004/px)); alb*=1.-.35*(1.-smoothstep(0.,.0032,abs(y-at+.0036)))*min(1.,.005/px); } }
    else if(m==11){ alb=(r2<.88?vec3(.76,.755,.725):r2<.94?vec3(.66,.52,.36):vec3(.50,.60,.70))*(.88+.17*gr.r); alb=mix(alb,vec3(.045,.17,.42),smoothstep(.0050,.0042,y)*step(.55,r3)*.8); }
    else if(m==12){ alb=render(r2)*(.80+.30*gr.r); alb=mix(alb,alb*vec3(.72,.66,.58),smoothstep(.62,.80,gs.g)*.7); alb=mix(alb,st*(.6+.5*joint),smoothstep(.0075,.0045,y)*.85); alb=mix(alb,vec3(.68,.62,.50),stripe(y-.0225,.0245,.0014,px)*step(.02,y)*.6); }
    else if(m==13){ alb=paint(r2)*(.66+.40*stripe(y,.0042,.0034,px))*(.80+.38*gr.g); alb=mix(alb,vec3(.68,.67,.63),drum?0.:1.-smoothstep(.0018,.0018+max(px,.0004),side)); alb=mix(alb,st*(.6+.5*joint),smoothstep(.0040,.0030,y)); }
    else if(m==14){ // white panels between posts, boarded below
      alb=vec3(.66,.63,.565)*(.86+.24*gr.r); vec3 wood=r3<.35?vec3(.36,.060,.035):vec3(.115,.068,.042); alb=mix(alb,wood*1.25*(.7+.5*stripe(vA.x,.0032,.0024,px)),step(y,.0062)); float p=max(stripe(vA.x+.0011,.0140,.0024,px),max(stripe(y-.0060,.0245,.0020,px),1.-smoothstep(.0026,.0032,vW.y-y+step(vW.y,y)))); if(!drum) p=max(p,1.-smoothstep(.0016,.0022,side)); alb=mix(alb,wood*(.8+.4*gr.g),p); }
    else alb=vec3(.44,.060,.035)*(.80+.40*gr.r);
    // windows and a door, storey by storey
    if((m<7||m>9)&&half_>.012&&y>0.&&(vM.y>0.||m>9)&&(!drum||vW.z>.0095)){ float gap=m==4?.030:.0225, hi=m==4?vW.y*.62:.0245; vec2 g=vec2(vA.x/gap+(drum?0.:floor(half_*2./gap)*.5),(y-(m==4?vW.y*.12:.0))/hi), id=floor(g), f=(fract(g)-.5)*vec2(gap,hi); float n=h21(id+seed*91.+vF*7.);
      bool gable=y>vW.y&&!drum; if((gable?side-(y-vW.y)*.9>.012:side>.006)&&g.y<(gable?9.:floor(vW.y/hi+.25))&&n<(m==4?.97:m==11||m==10?.24+.46*step(vW.y,.064):.86)){ vec2 z=m==4?vec2(.0042,hi*.34):m==14?vec2(.0050,.0052):m==10?vec2(.0030,.0042):m==12?vec2(.0034,.0066):vec2(.0040,.0058); bool door=id.y<.5&&vF<2.5&&vF>1.5&&n<.24&&m!=4; if(door){ z=vec2(.0046,.0088); f.y+=.0035; }
        vec2 q=abs(f)-z; if(m==4&&f.y>z.y-z.x) q.x=length(vec2(f.x,f.y-z.y+z.x))-z.x; float e=max(px*.7,.0004), in1=(1.-smoothstep(-e,e,q.x))*(1.-smoothstep(-e,e,q.y))*min(1.,z.x*2.2/px);
        if(m==10||m==13){ // a painted surround
          float fr=(1.-smoothstep(-e,e,max(q.x,q.y)-(m==13?.0012:.0017))); alb=mix(alb,m==13?vec3(.68,.67,.63):r3<.4?vec3(.045,.27,.30):r3<.75?vec3(.66,.60,.50):vec3(.10,.20,.40),fr*min(1.,.012/px)); }
        else if(!door&&m!=4&&m<14&&(r3>.45||m>10)){ float sh=(1.-smoothstep(-e,e,abs(abs(f.x)-z.x-.0026)-.0024))*(1.-smoothstep(-e,e,q.y)); alb=mix(alb,m==11?vec3(.035,.14,.40):r3>.8?vec3(.10,.17,.20):r3>.62?vec3(.10,.17,.10):m==12&&r3>.3?vec3(.13,.23,.15):vec3(.24,.075,.05),sh*min(1.,.009/px)); }
        vec3 rr=reflect(-V,N); vec3 pane=door?(m==11?vec3(.035,.14,.40):m==10?vec3(.05,.24,.27):vec3(.10,.060,.035)):m==14?vec3(.40,.36,.27)*(.45+.55*stripe(f.x,.0026,.0019,px)*stripe(f.y,.0036,.0028,px)):vec3(.020,.024,.030)+sky(vec3(rr.x,abs(rr.y),rr.z))*.10; alb=mix(alb,pane,in1);
        if(!door&&fract(n*37.)<vB.y) glow=in1*(.10+2.3*uNight)*(.6+.8*fract(n*91.)); } }
    alb=mix(alb,st*.75*(.6+.5*joint),smoothstep(.001,-.001,y)); alb*=mix(.62,1.,smoothstep(-.004,.014,y)); alb*=mix(vec3(1.),vec3(.62,.60,.52),vB.z*smoothstep(.35,.75,gs.g)); if(!drum) alb*=mix(.72,1.,smoothstep(.0,.007,vW.y-y+step(vW.y,y)*.02));
  }
  float ao=mix(texture(uAO,uv).r,1.,.35), sh=texture(uSh,uv).r*cloudShade(vP.xz), nl=max(dot(N,L),0.); N+=vec3(gr.r-.45,0.,gr.g-.45)*.25*step(px,.004);
  vec3 amb=mix(uHorizon*.55+uAmb*.45,uAmb*1.05,N.y*.5+.5)*ao, bounce=uSunCol*vec3(.30,.25,.15)*max(L.y,0.)*(.5-.5*N.y)*.45*sh;
  vec3 c=alb*(uSunCol*nl*sh+amb+bounce)+lamp*glow; c+=alb*firelight(uv)*.55;
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*.6,uLens*.8);
  o=vec4(haze(c,vP),1.); }`

/** A building's shadow, thrown flat along the light and laid on the ground. Drawn twice: once to mark it, once to darken. */
export const SHADE_VS =
  COMMON +
  PART +
  `
uniform mat4 uVP; out vec2 vS;
void main(){ vec3 p,n; vec2 a; vec4 w; float f; part(p,n,a,w,f); float up=max(p.y-iP.y,0.); vec3 L=lightAt(iP.z); vec2 d=L.xz/max(L.y,.16); p.xz-=d*up; vS=vec2(up,distance(uEye,p));
  float y=max(stand(p.xz),0.); p.y=y; p+=normalize(uEye-p)*(.004+vS.y*.0035); gl_Position=uVP*vec4(p,1.); }`
export const SHADE_FS =
  COMMON +
  `uniform float uMark; in vec2 vS; out vec4 o; void main(){ o=vec4(0.,0.,0.,mix(1.,mix(1.,.33,(1.-uNight*.5)*smoothstep(.02,.2,uLight.y)),uMark)); }`

/** What lies on the ground is drawn a little nearer than it, and more so where the eye looks along the ground, whose squares are coarser than a road. */
const NEARER = `
vec3 nearer(vec3 p,float by){ vec3 V=normalize(uEye-p); return p+V*(by+min((by+.006)*max(0.,.64/max(V.y*V.y,.01)-1.),.07)); }`
/** Fields: four corners laid over the ground. */
export const FIELD_VS =
  COMMON +
  NEARER +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iA; layout(location=2) in vec4 iB; layout(location=3) in vec4 iC;
uniform mat4 uVP; out vec3 vP; out vec2 vQ; flat out vec4 vC; flat out vec2 vL;
void main(){ vec2 p=mix(mix(iA.xy,iA.zw,aG.x),mix(iB.zw,iB.xy,aG.x),aG.y); vL=vec2(distance(iA.xy,iA.zw),distance(iA.xy,iB.zw)); vQ=aG*vL; vC=iC;
  vP=vec3(p.x,max(stand(p),0.),p.y); float d=distance(uEye,vP); vec3 q=nearer(vP,.002+d*.008); gl_Position=uVP*vec4(q,1.); }`
export const FIELD_FS =
  COMMON +
  LIT +
  TINT +
  `
uniform sampler2D uMat; in vec3 vP; in vec2 vQ; flat in vec4 vC; flat in vec2 vL; out vec4 o; // seed, fresh, cited, culture
void main(){ vec3 L=lightAt(vP.z); float px=distance(uEye,vP)*uPix, seed=vC.x, fresh=vC.y, r1=fract(seed*13.7), r2=fract(seed*57.1); vec2 uv=toUV(vP.xz); vec4 nt=texture(uN,uv), n1=texture(uNo,vP.xz*.47), n2=texture(uNo,vP.xz*3.1); vec2 nxz=nt.xy*2.-1.; vec3 N=normalize(vec3(nxz.x,sqrt(max(0.,1.-dot(nxz,nxz))),nxz.y));
  vec2 e=min(vQ,vL-vQ); float edge=min(e.x,e.y)+(n2.r-.5)*.010; bool along=r2<.7; float rowAt=(along?vQ.y:vQ.x), every=mix(.0085,.014,r1);
  float row=.5+.5*sin(rowAt/every*6.2832+(n1.r-.5)*2.); row=mix(row,.5,smoothstep(.12,.36,px/every));
  vec3 straw,green,earth=vec3(.165,.105,.066); crops(vC.w,r1,straw,green); float lat=latAt(vP.z), T=airAt(lat,vP.y); vec2 yr=yearAt(lat); float cold=1.-smoothstep(1.,9.,T); // stubble and winter wheat, then blossom, rape and poppies, then ripe corn
  straw=mix(straw,mix(vec3(.225,.165,.095),earth,step(.55,r1)*.7),cold*.85); green=mix(green,vec3(.075,.125,.040),cold*.7); float may=max(-yr.y,0.)*smoothstep(3.,9.,T); green=mix(green,r2<.30?vec3(.52,.42,.030):r2<.42?vec3(.30,.17,.46):vec3(.10,.23,.030),may*(vC.w<1.5?.8:.35)); straw=mix(straw,vec3(.225,.235,.065),may*.4);
  float lately=smoothstep(.22,.5,fresh+(r2-.5)*.10);
  vec3 alb=mix(straw,green,lately); if(r2>.86) alb=mix(earth,alb,.25);
  alb*=(.66+.50*row)*(.70+.35*n1.g+.35*n2.g);
  vec3 up=vec3(0.); float bump=cos(rowAt/every*6.2832+(n1.r-.5)*2.)*(1.-smoothstep(.12,.36,px/every)); N=normalize(N+(along?vec3(0.,0.,1.):vec3(1.,0.,0.))*bump*.22);
  float patchy=n1.g*.6+texture(uNo,vP.xz*.9+3.).b*.6; alb=mix(vec3(dot(alb,vec3(.3,.6,.1))),alb,.86)*mix(.74,1.0,smoothstep(.30,.85,patchy)); // no crop stands evenly
  // what grows in rows of its own: lavender and vines with bare ground between, olive trees, rice under water
  float c4=vC.w, far=smoothstep(.0035,.012,px); bool rice=c4>4.5&&r1<.6, vine=c4>1.5&&c4<2.5&&r1<.72, olive=c4>2.5&&c4<3.5; float shine=0.;
  if(vine){ float k=stripe(rowAt,.0165,.0098,px); alb=mix(mix(vec3(.30,.215,.140),alb,.35),alb*1.35,k); }
  if(olive){ vec2 g=vQ/.030, id=floor(g), f=(fract(g)-.5+(h21(id+seed*31.)-.5)*.3)*.030; float w=max(px,.001), t=1.-smoothstep(.0078-w,.0078+w,length(f)), u=1.-smoothstep(.0085-w,.0085+w,length(f+vec2(-.004,.004))); vec3 leaf=mix(vec3(.105,.120,.062),vec3(.085,.135,.040),lately)*(.7+.7*n2.g);
    alb=mix(alb*(1.-.45*u),leaf,t*(1.-far)); alb=mix(alb,mix(alb,leaf,.26),far); }
  if(rice){ shine=lately*smoothstep(.35,.62,n1.r*.6+r2*.6); }
  float hw=.0065*(.3+1.4*n2.b), hedge=(1.-smoothstep(hw,hw+max(px,.002),edge))*max(smoothstep(.38,.52,n1.b*.7+r1*.45),step(2.5,c4))*min(1.,.010/px); alb=mix(alb,(c4>2.5?c4>4.5?vec3(.21,.20,.085):vec3(.33,.29,.235):vec3(.050,.075,.026))*(.5+1.1*n2.g),hedge*.9); // hedges, dry walls or dikes
  vec4 mt=texture(uMat,uv); float snow=smoothstep(.16,.76,mt.g+(n2.g-.5)*.3-bump*.10); alb=mix(alb,SNOW,snow); shine*=1.-snow;
  float a=smoothstep(-.004,max(px*1.5,.012),edge)*mix(.66,.95,smoothstep(0.,.5,fresh))*(.82+.36*n1.r); a=max(a,hedge)*(1.-smoothstep(.35,.65,mt.r))*(1.-smoothstep(.3,.6,mt.b));
  float ao=mix(texture(uAO,uv).r,1.,.12), sh=texture(uSh,uv).r*cloudShade(vP.xz); vec3 amb=mix(uHorizon*.55+uAmb*.35,uAmb,N.y*.5+.5)*ao*ao*1.05;
  vec3 c=alb*(uSunCol*max(dot(N,L),0.)*sh+amb); if(shine>0.){ vec3 V=normalize(uEye-vP), R=reflect(-V,normalize(vec3(nxz.x,8.,nxz.y))); float fr=.06+.94*pow(1.-max(V.y,0.),5.); c=mix(c,sky(vec3(R.x,abs(R.y),R.z))*(.25+fr),shine*(1.-hedge)*(.55-.30*row)); }
  c+=alb*firelight(uv);
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*.5,uLens*.8);
  float mi=mist(vP,uv); c=mix(c,uAmb*1.15+uSunCol*.30,mi); o=vec4(haze(c,vP),a); }`

/** Roads: one piece of each at a time, bent to meet the next. */
export const ROAD_VS =
  COMMON +
  NEARER +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iA; layout(location=2) in vec4 iB; layout(location=3) in vec4 iC; // x,z,x,z · normals · width, along, step, street
uniform mat4 uVP; uniform float uPix; out vec3 vP; out vec3 vQ; flat out vec2 vC;
void main(){ vec2 b=mix(iA.xy,iA.zw,aG.x), n=mix(iB.xy,iB.zw,aG.x); float d=length(vec3(uEye.x-b.x,uEye.y,uEye.z-b.y)), px=d*uPix, w=max(iC.x*1.5,px*1.5); vec2 p=b+n*(aG.y-.5)*w; vQ=vec3((aG.y-.5)*w,iC.y+aG.x*iC.z,min(1.,iC.x*1.1/px)); vC=vec2(iC.x*.5,iC.w);
  // over a rise, each end is lifted by as much as the ground bulges between the two
  vec2 reach=(iA.zw-iA.xy)*.5; float h=stand(p), bulge=max(0.,h-(hAt(toUV(p-reach),0)+hAt(toUV(p+reach),0))*.5);
  vP=vec3(p.x,max(h,0.),p.y); vec3 q=nearer(vP,.003+d*.0028); q.y+=min(bulge,.03); gl_Position=uVP*vec4(q,1.); }`
export const ROAD_FS =
  COMMON +
  LIT +
  `
in vec3 vP; in vec3 vQ; flat in vec2 vC; out vec4 o;
void main(){ vec3 L=lightAt(vP.z); float px=distance(uEye,vP)*uPix; vec2 uv=toUV(vP.xz); vec4 nt=texture(uN,uv), n1=texture(uNo,vP.xz*2.3), n2=texture(uNo,vP.xz*9.); vec2 nxz=nt.xy*2.-1.; vec3 N=normalize(vec3(nxz.x,sqrt(max(0.,1.-dot(nxz,nxz))),nxz.y));
  float x=abs(vQ.x), wet=smoothstep(.30,.45,nt.b); vec3 alb=mix(vec3(.40,.325,.225),vec3(.33,.30,.255),vC.y)*(.62+.40*n1.g+.42*n2.r); alb*=1.-.28*smoothstep(.0045,.0,abs(x-vC.x*.48))*(1.-vC.y)*(1.-smoothstep(.002,.006,px)); alb=mix(alb,vec3(.40,.37,.32)*(.7+.5*n2.g),wet)*(1.-.45*uNight);
  float a=(1.-smoothstep(vC.x-max(px*.6,.003),vC.x+max(px*.6,.003),x+(n1.r-.5)*.010*(1.-wet)))*vQ.z*.94; if(px>vC.x) a=vQ.z*.8*(1.-smoothstep(.3,1.,x/(px*.75)));
  float ao=mix(texture(uAO,uv).r,1.,.12), sh=texture(uSh,uv).r*cloudShade(vP.xz); vec3 c=alb*(uSunCol*max(dot(N,L),0.)*sh+mix(uHorizon*.55+uAmb*.35,uAmb,N.y*.5+.5)*ao*ao); c+=alb*firelight(uv); c+=alb*vec3(1.,.55,.22)*vC.y*uNight*.12;
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*.7,uLens*.8);
  float mi=mist(vP,uv); c=mix(c,uAmb*1.15+uSunCol*.30,mi); o=vec4(haze(c,vP),a); }`

/** A building from so far off that it is a speck of roof by day and a lamp by night. */
export const SPECK_VS =
  COMMON +
  LIT +
  TINT +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iP; layout(location=2) in vec4 iK; // top, size · roof, lit, seed, worn
uniform mat4 uVP; uniform vec3 uRight,uUp; out vec2 vQ; flat out vec4 vK,vAir; flat out vec2 vS; flat out vec3 vRoof,vWall;
void main(){ vec3 L=lightAt(iP.z); float d=distance(uEye,iP.xyz), px=d*uPix, r=max(iP.w*.5,px*.95), seed=fract(iK.z*41.7); bool lamp=iK.y>0.&&uNight>.3; if(lamp) r=max(r,px*1.7); vec2 q=aG*2.-1.; vQ=q; vK=iK; vS=vec2(iP.w/px,r/px);
  // there are thousands, each a few pixels: the light on one is the light at its middle
  vec3 p=iP.xyz; vec2 uv=toUV(p.xz); float sh=textureLod(uSh,uv,0.).r*cloudShade(p.xz), ao=textureLod(uAO,uv,0.).r; vec3 light=uSunCol*(.35+.55*max(L.y,0.))*sh+uAmb*ao+firelight(uv)*.55;
  vRoof=mix(roofOf(iK.x,seed),SNOW,snowOn(p,vec3(0.,1.,0.),.5,.5)*.85); vWall=mix(vRoof,wallOf(iK.x,fract(iK.z*7.3)),.7)*light; vRoof*=light; vAir=airTo(p);
  gl_Position=uVP*vec4(p+(uRight*q.x+uUp*q.y*.8)*r+normalize(uEye-p)*(.02+d*.004),1.); }`
export const SPECK_FS =
  COMMON +
  `
uniform float uLens; in vec2 vQ; flat in vec4 vK,vAir; flat in vec2 vS; flat in vec3 vRoof,vWall; out vec4 o;
void main(){ float big=smoothstep(3.6,2.2,vS.x); vec3 c=vQ.y<-.35?vWall:vRoof;
  float a=(1.-smoothstep(.75,1.05,max(abs(vQ.x),abs(vQ.y))))*(vK.y>0.?1.-uNight:1.)*clamp(.42+vS.x*.3,0.,.95)*big, l=vK.y>0.?exp(-dot(vQ,vQ)*4.5)*max(0.,1.-dot(vQ,vQ))*uNight*big:0.;
  if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*.7,uLens*.8);
  c=mix(c,vec3(1.5,.86,.34)*(.35+1.1*vK.y),l); o=vec4(through(vAir,c),max(a*(1.-uNight*.4),l)); }`

/** A whole town from far off: a patch of roofs in a patchwork of fields by day, and at night the
 *  glow of the houses in use. It keeps a few pixels however far the camera is. */
export const HAZE_VS =
  COMMON +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iP; layout(location=2) in vec4 iK; // middle, half_ · roof, lamps, seed, fields
uniform mat4 uVP; uniform float uPix; out vec2 vQ; out vec3 vP; flat out vec4 vK; flat out vec2 vS;
void main(){ float d=distance(uEye,iP.xyz), px=d*uPix, r=max(iP.w,px*(.7+4.*iK.w)); vec2 q=aG*2.-1.; vQ=q*2.6; vK=iK; vS=vec2(iP.w/px,r/px);
  vP=iP.xyz+vec3(q.x,0.,q.y)*r*2.6; gl_Position=uVP*vec4(vP+normalize(uEye-vP)*(.05+d*.012),1.); }`
export const HAZE_FS =
  COMMON +
  LIT +
  TINT +
  `
in vec2 vQ; in vec3 vP; flat in vec4 vK; flat in vec2 vS; out vec4 o;
void main(){ vec3 L=lightAt(vP.z); vec2 uv=toUV(vP.xz); float r=length(vQ), n=texture(uNo,vQ*.19+vK.z*3.7).r-.5, m=vK.x, near=smoothstep(9.,3.5,vS.x), far=smoothstep(26.,9.,vS.x); if(r>2.6||far<=0.) discard;
  float t=vK.z*6.28; vec2 g=mat2(cos(t),-sin(t),sin(t),cos(t))*vQ*3.4; g.x+=floor(g.y)*.37; float h=h21(floor(g)+vK.z*91.), k=h21(floor(g)+vK.z*37.);
  vec3 rest,fresh; crops(m<.5?2.:m<8.5&&m>7.5?4.:m>8.5&&m<9.5?3.:m>10.5&&m<11.5?5.:m>12.5?1.:0.,k,rest,fresh); vec3 farm=mix(rest,fresh,step(.62,fract(h*7.)));
  float s=h21(floor(vQ*min(vS.y*.6,9.))+vK.z*13.); vec3 roof=roofOf(m,s)*1.35; roof=mix(roof,wallOf(m,fract(s*9.))*1.3,step(.55,s)*.85);
  // a town of a few pixels is the stone and dust that its roofs and streets come to, with a ragged edge
  float tiny=smoothstep(9.,2.5,vS.y); roof=mix(roof,mix(roof,m<7.5?vec3(.58,.52,.43):mix(roofOf(m,.3),wallOf(m,.2),.6)*1.1,.72),tiny); float T=airAt(latAt(vP.z),vP.y), white=smoothstep(1.,-3.,T); roof=mix(roof,SNOW,white*.6); farm=mix(mix(farm,vec3(.24,.19,.11),(1.-smoothstep(1.,9.,T))*.7),SNOW,white*.7);
  float core=smoothstep(1.15,mix(.7,.1,tiny),r+n*mix(1.5,2.6,tiny)), ring=smoothstep(2.35,1.5,r+n*1.7)*step(.24,h)*.75*sqrt(vK.w); vec3 alb=mix(farm,roof,core);
  float sh=texture(uSh,uv).r*cloudShade(vP.xz), ao=texture(uAO,uv).r; vec3 c=alb*(uSunCol*(.30+.55*max(L.y,0.))*sh+uAmb*ao); if(uLens>.001) c=mix(c,vec3(dot(c,vec3(.3,.55,.15)))*.7,uLens*.8);
  float a=max(core*.8,ring)*near*(1.-uNight*.55), l=exp(-r*r*1.5)*vK.y*uNight*far*(1.-.6*uLens); c=mix(c,vec3(1.9,.98,.36)*(.35+vK.y),clamp(l*1.3,0.,1.)); o=vec4(haze(c,vP),max(a,l*.85)); }`

/** Smoke over a thread that is running, and over the chimneys of houses in use. */
export const SMOKE_VS =
  COMMON +
  `
layout(location=0) in vec2 aG; layout(location=1) in vec4 iP; layout(location=2) in vec4 iK; // foot, size · puff, seed, strength
uniform mat4 uVP; uniform vec3 uRight,uUp; out vec2 vQ; out vec3 vP; flat out vec3 vK;
void main(){ float t=fract(iK.x+uTime*.03), h=t*iP.w; vec3 c=iP.xyz+vec3(.42*h*h/iP.w*1.6+.03*sin(t*9.+iK.y*40.)*h,h,-.16*h*h/iP.w+.03*cos(t*7.+iK.y*20.)*h); float r=iP.w*(.022+.13*pow(t,.8)); vec2 q=aG*2.-1.; vQ=q; vK=vec3(t,iK.y,iK.z); vP=c+(uRight*q.x+uUp*q.y)*r; gl_Position=uVP*vec4(vP,1.); }`
export const SMOKE_FS =
  COMMON +
  LIT +
  `
in vec2 vQ; in vec3 vP; flat in vec3 vK; out vec4 o;
void main(){ vec3 L=lightAt(vP.z); float r=length(vQ); if(r>1.) discard; float n=texture(uNo,vQ*.16+vK.yx*vec2(3.1,1.7)).r*.6+texture(uNo,vQ*.37+vK.yy).g*.4; float a=(1.-r*r)*smoothstep(.22,.62,n+.30*(1.-r))*smoothstep(0.,.04,vK.x)*pow(1.-vK.x,1.3)*vK.z;
  vec3 c=vec3(.62,.60,.58)*(uSunCol*(.30+.25*max(dot(normalize(vec3(vQ.x,.6,vQ.y)),L),0.))+uAmb*1.2); c+=vec3(1.,.35,.08)*exp(-vK.x*16.)*(.4+uNight); o=vec4(haze(c,vP),a); }`
