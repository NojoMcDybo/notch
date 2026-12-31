// Packt Vorlage, Zeichner und Modelle in eine Datei: node tools/controller/vorschau.mjs <Modellordner> <Ziel>
import{readFileSync as r,writeFileSync as w,existsSync as e}from"node:fs";
const[,,dir,out]=process.argv,at=f=>new URL(f,import.meta.url),M={};
for(const n of["gamesir","xbox","dualsense","switch"])if(e(`${dir}/${n}.bin`))M[n]={head:JSON.parse(r(`${dir}/${n}.json`,"utf8")),bin:r(`${dir}/${n}.bin`).toString("base64")};
const js=r(at("../../src/pad3d.js"),"utf8").replace(/^export\{.*\};?$/m,"").replace(/^export /gm,"")+"\nconst MODELS="+JSON.stringify(M)+";";
w(out,r(at("vorschau.html"),"utf8").replace("/*PAD3D*/",()=>js));console.log(Object.keys(M).join(", "),r(out).length>>10,"KB");
