const fs = require("node:fs");
const zlib = require("node:zlib");
function crc32(buf){let c=~0;for(const b of buf){c^=b;for(let k=0;k<8;k++)c=(c>>>1)^(0xedb88320&-(c&1));}return ~c>>>0;}
function chunk(type,data){const len=Buffer.alloc(4);len.writeUInt32BE(data.length);const t=Buffer.from(type);const crc=Buffer.alloc(4);crc.writeUInt32BE(crc32(Buffer.concat([t,data])));return Buffer.concat([len,t,data,crc]);}
const W=64,H=64;
const glyphs={
 O:["01110","10001","10001","10001","10001","10001","01110"],
 R:["11110","10001","10001","11110","10100","10010","10001"],
 B:["11110","10001","10001","11110","10001","10001","11110"]
};
function png(file, hex, letter){
 const rgb=[parseInt(hex.slice(1,3),16),parseInt(hex.slice(3,5),16),parseInt(hex.slice(5,7),16)];
 const scale=5, gw=5*scale, gh=7*scale, ox=Math.floor((W-gw)/2), oy=Math.floor((H-gh)/2);
 const raw=Buffer.alloc((W*4+1)*H);
 const g=glyphs[letter];
 for(let y=0;y<H;y++){
  const off=y*(W*4+1); raw[off]=0;
  for(let x=0;x<W;x++){
   let px=rgb;
   const gx=Math.floor((x-ox)/scale), gy=Math.floor((y-oy)/scale);
   if(gx>=0&&gx<5&&gy>=0&&gy<7&&g[gy]?.[gx]==="1") px=[255,255,255];
   const p=off+1+x*4; raw[p]=px[0];raw[p+1]=px[1];raw[p+2]=px[2];raw[p+3]=255;
  }
 }
 const ihdr=Buffer.alloc(13); ihdr.writeUInt32BE(W,0); ihdr.writeUInt32BE(H,4); ihdr[8]=8; ihdr[9]=6;
 fs.writeFileSync(file,Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk("IHDR",ihdr),chunk("IDAT",zlib.deflateSync(raw)),chunk("IEND",Buffer.alloc(0))]));
}
png("public/wallets/okx.png","#0b0b0b","O");
png("public/wallets/rabby.png","#6c5ce7","R");
png("public/wallets/brave.png","#fb542b","B");
console.log("written");
