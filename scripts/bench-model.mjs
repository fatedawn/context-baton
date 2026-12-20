const TURNS=60, BASE=12000, GROW=3200, ROLL=90000, HO=3000;
function single(){let c=BASE,t=0,cp=0;for(let i=0;i<TURNS;i++){c+=GROW;if(c>200000){t+=c;c=BASE+18000;cp++;}t+=c;}return{totalIn:t,compactions:cp};}
function roll(){let c=BASE,t=0,r=0;for(let i=0;i<TURNS;i++){c+=GROW;if(c>ROLL){c=BASE+HO;r++;}t+=c;}return{totalIn:t,rollovers:r};}
const eff=(t,h)=>(t*(1-h)+t*h*0.1)/1e6;
const a=single(), b=roll();
console.log(JSON.stringify({single:a,rollover:b,savingsPct:+((1-b.totalIn/a.totalIn)*100).toFixed(1),cache:[0,0.5,0.8,0.9].map(h=>({hitPct:h*100,single:+eff(a.totalIn,h).toFixed(3),rollover:+eff(b.totalIn,h).toFixed(3),pct:+((1-eff(b.totalIn,h)/eff(a.totalIn,h))*100).toFixed(1)}))},null,2));
