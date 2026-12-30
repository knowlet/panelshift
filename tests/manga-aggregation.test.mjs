import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import ts from "typescript";

const source = await readFile(new URL("../app/lib/manga.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText;
const { buildTranslationRegions } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled).toString("base64")}`
);

const box = (x,y,w,h,text,score=0.87) => ({
  poly: [[x,y],[x+w,y],[x+w,y+h],[x,y+h]], text, score,
});
// Full output snapshots taken from unchanged develop 6a08ada and the prior
// orientation/cluster integration. The square fixtures match both trees.
// Every confidence sum, region ID, order, rectangle and polygon is covered.
const fixtures = [
  ["horizontal-chain", Array.from({length:20},(_,i)=>box(120+(i%3)*10,30+18*i,60,11,"行"+i,0.7+i*0.01)), "046ea5e1c9fd9e64dd8f476a32af83d30d73979e7d8fd2389eef059a23283860"],
  ["vertical-chain", Array.from({length:20},(_,i)=>box(30+18*i,120+(i%3)*10,11,60,"列"+i,0.7+i*0.01)), "47c9aaa672a3e92b3dae1997c110eaaf60a878e2437f53e5b30c2b5b2a42168a"],
  ["overlap-ties", Array.from({length:100},(_,i)=>box(300+(i%4)*12,250+(i%5)*9,60,12,"Text "+i,0.5+(i%7)*0.07)), "c7b11815fdaa93b855de8e41e600507d1e3ffd7da0bda2fd4014441bf90e65c6"],
  ["mixed-clipped", [box(-25,30,100,15,"A",1.4),box(60,46,50,17,"B",0.2),box(890,24,25,100,"右",0.8),box(910,44,25,110,"左",0.6),box(400,660,120,25,"C",0.5),box(30,30,0,0,"bad"),box(50,50,50,10," "),box(80,80,50,10,"bad",NaN)], "242092941209c3d26689d1b3ecc8c1e9ffa5b85e09c19e057dc60daea8728577"],
];

for (const [name, items, expected] of fixtures) {
  test(`OCR aggregation preserves exact ${name} output for all language/order settings`, () => {
    const data = [];
    for (const language of ["auto","ja","en"]) {
      for (const direction of ["auto","rtl","ltr"]) {
        data.push(buildTranslationRegions(items,1000,1000,language,direction));
      }
    }
    assert.equal(createHash("sha256").update(JSON.stringify(data)).digest("hex"), expected);
  });
}

test("empty input and singleton confidence preserve their contract", () => {
  assert.deepEqual(buildTranslationRegions([],1000,1000,"en","ltr"), []);
  const result = buildTranslationRegions([box(100,100,60,10,"One",0.8)],1000,1000,"en","ltr");
  assert.equal(result.length,1);
  assert.equal(result[0].sourceText,"One");
  assert.equal(result[0].score,0.8);
  assert.equal(result[0].mergeConfidence,1);
});
