// Optical finish over the Three.js geometry pass. All distances use frame height.
export const finish = `
float hash(vec2 p){
 vec3 q=fract(p.xyx*vec3(.1031,.103,.0973));
 q+=dot(q,q.yzx+33.33);
 return fract((q.x+q.y)*q.z);
}
float noise(vec2 p){
 vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
 return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.),f.x),f.y);
}
float cloud(vec2 p){
 float sum=0.;
 for(int i=0;i<5;i++){sum+=noise(p)*exp2(-float(i)-1.);p=mat2(1.7,1.2,-1.2,1.7)*p+7.;}
 return sum;
}
vec3 readPlate(vec2 p){return texture2D(uSource,clamp(p,.001,.999)).rgb;}
float luma(vec3 s){return dot(s,vec3(.24,.66,.10));}
float flash(float dt){return exp(-abs(dt)*12.);}
vec4 effect(vec2 uv){
 float t=uSeconds,dt=t-6.58;
 vec2 aspect=vec2(uResolution.x/uResolution.y,1.);
 vec2 p=(uv-.5)*aspect;
 float r=length(p);
 float lock=flash(t-3.13)+flash(t-3.45)+flash(t-3.77);
 vec2 xy=uv+.003*lock*vec2(sin(122.*t),cos(179.*t));
 vec3 raw=readPlate(xy);
 float y=luma(raw);
 vec3 glow=vec3(0.),soft=vec3(0.);
 float shade=0.;
 for(int i=1;i<=32;i++){
  float n=float(i),a=2.4*n;
  vec2 offset=vec2(cos(a),sin(a))*n*n*.000092/aspect;
  vec3 sampleColor=readPlate(xy+offset);
  float b=luma(sampleColor);
  shade+=clamp(y-b,0.,.38);
  if(i<=10)soft+=sampleColor;
  glow+=sampleColor*smoothstep(.43,.87,b);
 }
 vec3 c=mix(raw,soft*.1,.42*smoothstep(.49,1.,r));
 // Bevel highlights, deep recesses, cold steel and copper.
 c=mix(vec3(luma(c)),c,.63);
 c*=1.-.053*shade;
 c+=.5*(y-luma(soft*.1))*smoothstep(.09,.52,y);
 float grain=hash(gl_FragCoord.xy+floor(uFrame)*.23);
 vec2 brushed=vec2(dot(p,vec2(.94,.34)),dot(p,vec2(-.34,.94)));
 float scuff=noise(brushed*vec2(51.,696.));
 c*=.83+.18*scuff+.11*grain;
 c=pow(max(c,vec3(0.)),vec3(1.24,1.14,1.10))*vec3(.92,1.03,1.1);
 c+=vec3(.005,.018,.025);
 c+=glow*.048;
 // Coolant vents across the radial arms.
 float steam=clamp(lock*.44+1.3*exp(-abs(dt-.38)*1.25),0.,1.);
 vec2 drift=p*3.6-vec2(t*.41,t*.93);
 float mist=cloud(drift+cloud(drift*1.8));
 float vent=pow(.5+.5*cos(atan(p.y,p.x+.00001)*12.),3.)*smoothstep(.21,.44,r);
 c+=vec3(.39,.61,.65)*pow(mist,2.4)*(.31+steam*(.56+vent*1.8));
 // Spindle flare and shock at the last latch.
 float arc=smoothstep(4.25,6.19,t)*(.13+.48*flash(dt)+.18*smoothstep(0.,.46,dt));
 vec3 plasma=vec3(.29,1.,.84);
 c+=plasma*arc*(2.5*exp(-r*5.)+exp(-abs(p.y)*230.)*exp(-abs(p.x)*2.));
 c+=vec3(.75,1.,.93)*flash(dt-.09)*1.5;
 c+=plasma*exp(-abs(r-dt*1.55)*42.)*.23*step(0.,dt);
 // Ballistic sparks at the jaw contacts and on the release stroke.
 for(int j=0;j<3;j++){
  float k=float(j);
  float age=t-(3.13+k*.32);
  vec2 origin=vec2(-.27+k*.11,.05-k*.084);
  if(t>6.){age=dt-.07*k;origin=vec2(0.);}
  if(age<0.||age>1.15)continue;
  vec2 q=p-origin+vec2(0.,.43*age*age);
  float a=atan(q.y,q.x+.00001)*17.;
  float h=hash(vec2(floor(a),k));
  float travel=age*(.24+h*1.42);
  float across=(fract(a)-.5)*length(q)/17.;
  float spark=exp(-abs(across)*970.-abs(length(q)-travel)*57.);
  c+=vec3(1.,.47,.12)*spark*step(.67,h)*2.6*exp(-age*2.);
 }
 c*=1.-.77*smoothstep(.32,1.05,r);
 c+=(grain-.5)*.029;
 c*=smoothstep(0.,.23,t)*(1.-smoothstep(8.38,8.99,t));
 return vec4(c,1.);
}`;
