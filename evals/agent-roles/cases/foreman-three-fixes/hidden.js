const p=process.argv[2];const m=require(p+'/money.js'),d=require(p+'/dates.js');const e=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const r=[e(m.split(10,3),[4,3,3]),e(m.split(100,3).reduce((a,b)=>a+b),100),e(m.split(2,5),[1,1,0,0,0]),m.format(150)==='$1.50',m.format(5)==='$0.05',m.format(-150)==='-$1.50',m.format(0)==='$0.00',d.isWeekend('2026-12-27')===true,d.isWeekend('2026-12-26')===true,d.isWeekend('2026-12-25')===false];
console.log(r.filter(Boolean).length+'/'+r.length)
