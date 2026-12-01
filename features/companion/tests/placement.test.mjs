import test from 'node:test';
import assert from 'node:assert/strict';
import { collectCompanionObstacles, findCompanionPosition } from '../web/placement.js';
import {layout as example,obstacles as exampleObstacles} from './fixtures/farthest-layout.mjs';

const box = (left, top, width, height, weight = 1) => ({ left, top, right: left + width, bottom: top + height, width, height, weight });
const overlaps = (position, obstacle, { width = 148, height = 164 } = {}) => position.x - 18 < obstacle.right && position.x - 18 + width > obstacle.left && position.y - 18 < obstacle.bottom && position.y - 18 + height > obstacle.top;

test('an empty journal balances all four boundary distances instead of choosing a corner', () => {
  const position = findCompanionPosition({ width: 900, height: 650 });
  assert.deepEqual(position, { x: 394, y: 261 });
  assert.equal(position.x - 18, 900 - (position.x + 112 + 18));
  assert.equal(position.y - 18, 650 - (position.y + 128 + 18));
});

test('a saved user position remains a tie preference but never overrides occupied content', () => {
  const preferred = { x: 394, y: 261 }, obstacles = [box(420, 290, 260, 240)];
  assert.deepEqual(findCompanionPosition({ width: 900, height: 650, preferred }), preferred);
  const position = findCompanionPosition({ width: 900, height: 650, preferred, obstacles });
  assert.equal(overlaps(position, obstacles[0]), false);
});

test('the search finds an interior gap when all four corners contain content', () => {
  const obstacles = [box(0, 0, 420, 240), box(480, 0, 420, 240), box(0, 410, 420, 240), box(480, 410, 420, 240)];
  const position = findCompanionPosition({ width: 900, height: 650, obstacles });
  assert.equal(obstacles.some(obstacle => overlaps(position, obstacle)), false);
  assert.ok(position.y >= 258 && position.y <= 264, 'the complete frame fits in the thin central gap');
});

test('a conversation reserves its whole sidecar and frost when avoiding a diary card', () => {
  const obstacles = [box(0, 0, 900, 420), box(510, 420, 390, 230)];
  const position = findCompanionPosition({ width: 900, height: 650, chatWidth: 300, obstacles });
  for (const obstacle of obstacles) assert.equal(overlaps(position, obstacle, { width: 448 }), false);
  assert.ok(position.x + 112 + 300 + 18 <= 510);
});

test('the more isolated side wins over a saved position in a narrow clear pocket', () => {
  const obstacles = [box(650, 0, 40, 700)], preferred = { x: 720, y: 500 };
  const position = findCompanionPosition({ width: 1200, height: 700, chatWidth: 300, preferred, obstacles });
  assert.ok(position.x + 112 + 300 + 18 <= 650, 'the larger left region wins over the clear saved position on the right');
  assert.ok(Math.abs(position.y - 18 + 164 / 2 - 350)<1, 'the frame balances its distance from the top and bottom borders');
});

test('a roomy lower neighborhood wins over a broad but shallow upper strip', () => {
  const obstacles = [box(0, 210, 1200, 20), box(0, 230, 450, 470)];
  const position = findCompanionPosition({ width: 1200, height: 700, chatWidth: 300, preferred: { x: 42, y: 42 }, obstacles });
  assert.ok(position.x - 18 >= 450 && position.y - 18 >= 230, 'the taller lower region has more empty area than the wider upper strip');
  assert.equal(obstacles.some(obstacle => overlaps(position, obstacle, { width: 448 })), false);
});

test('a larger region that cannot fit the frame does not beat a smaller suitable region', () => {
  const obstacles = [box(0, 188, 1200, 20), box(0, 208, 750, 492)];
  const position = findCompanionPosition({ width: 1200, height: 700, chatWidth: 300, obstacles });
  assert.ok(position.y + 128 + 18 <= 188, 'only the upper strip fits the conversation width');
  assert.equal(obstacles.some(obstacle => overlaps(position, obstacle, { width: 448 })), false);
});

test('overlapping and off-page obstacles and zero-weight decorations do not create false empty regions', () => {
  const obstacles = [box(-100, -100, 750, 900), box(0, 0, 650, 700), box(700, 0, 500, 700, 0)];
  const position = findCompanionPosition({ width: 1200, height: 700, chatWidth: 300, obstacles });
  assert.ok(position.x - 18 >= 650);
  assert.equal(overlaps(position, obstacles[0], { width: 448 }), false);
});

test('the distance search matches or exceeds a dense independent brute-force oracle across varied layouts', () => {
  let seed = 307;
  const next = limit => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % limit; };
  for (let sample = 0; sample < 60; sample++) {
    const obstacles = Array.from({ length: 5 }, () => box(next(8) * 100, next(6) * 100, (next(3) + 1) * 100, (next(3) + 1) * 100));
    const distance=(x,y)=>Math.min(x,800-x-250,y,600-y-110,...obstacles.map(obstacle=>Math.hypot(Math.max(x-obstacle.right,obstacle.left-x-250,0),Math.max(y-obstacle.bottom,obstacle.top-y-110,0))));
    let oracle=-1;
    for(let x=0;x<=550;x+=10)for(let y=0;y<=490;y+=10){
      if(obstacles.some(obstacle=>x<obstacle.right&&x+250>obstacle.left&&y<obstacle.bottom&&y+110>obstacle.top))continue;
      oracle=Math.max(oracle,distance(x,y));
    }
    if(oracle<0)continue;
    const position=findCompanionPosition({width:800,height:600,petWidth:150,petHeight:110,chatWidth:100,padding:0,margin:0,obstacles});
    assert.ok(distance(position.x,position.y)>=oracle-.75,`sample ${sample} retains the farthest neighborhood (oracle ${oracle})`);
  }
});

test('dense obstacles do not conceal the large clear lower neighborhood', () => {
  const obstacles = Array.from({ length: 400 }, (_, at) => box(at * 2, at % 173, 1, 1));
  const position = findCompanionPosition({ width: 1000, height: 700, chatWidth: 300, obstacles });
  assert.ok(position.y - 18 >= 173);
  assert.equal(obstacles.some(obstacle => overlaps(position, obstacle, { width: 448 })), false);
});

test('the expanded frame sits inside a content-free neighborhood rather than touching either diary edge', () => {
  const obstacles = [box(300,0,20,800),box(1000,0,20,800)];
  const position = findCompanionPosition({width:1400,height:800,chatWidth:300,preferred:{x:338,y:42},obstacles});
  assert.ok(position.x-18>=420,'left content has at least 100px breathing room');
  assert.ok(position.x-18+448<=900,'right content also has at least 100px breathing room');
});

test('an isolated neighborhood beats a larger thin strip whose content would surround the conversation', () => {
  const obstacles=[box(0,190,1200,20),box(0,210,700,590),box(700,550,500,250)];
  const position=findCompanionPosition({width:1200,height:800,chatWidth:300,obstacles});
  assert.ok(position.x-18>=720&&position.y-18>=230,'the smaller lower pocket offers more room around the whole frame');
  assert.equal(obstacles.some(obstacle=>overlaps(position,obstacle,{width:448})),false);
});

test('a full page chooses the lowest-coverage available place instead of the previous corner', () => {
  const obstacles = [box(0, 0, 900, 650), box(400, 0, 500, 650, 3)];
  const position = findCompanionPosition({ width: 900, height: 650, obstacles });
  assert.ok(position.x + 112 + 18 <= 400);
  assert.ok(position.y>=42&&position.y+128+18<=626);
});

test('narrow screens adapt the outer margin while keeping the expanded frame in view', () => {
  const position = findCompanionPosition({ width: 300, height: 240, petWidth: 90, petHeight: 104, chatWidth: 154 });
  assert.equal(position.x - 18, 10);
  assert.equal(position.x + 90 + 154 + 18, 290);
  assert.ok(position.y - 18 >= 24);
  assert.ok(position.y + 104 + 18 <= 216);
});

test('a resize independently recalculates a legal position for the new viewport', () => {
  const before = findCompanionPosition({ width: 1280, height: 800 });
  const after = findCompanionPosition({ width: 390, height: 600, preferred: before, obstacles: [box(200, 300, 190, 300)] });
  assert.ok(after.x >= 42 && after.x + 112 + 18 <= 366);
  assert.ok(after.y >= 42 && after.y + 128 + 18 <= 576);
  assert.equal(overlaps(after, box(200, 300, 190, 300)), false);
});

test('invalid geometry and an impossibly small viewport still return finite coordinates', () => {
  const result = findCompanionPosition({ width: 1, height: 1, preferred: { x: Infinity, y: NaN }, obstacles: [null, { left: NaN }, box(0, 0, 5, 5)] });
  assert.ok(Number.isFinite(result.x) && Number.isFinite(result.y));
  assert.deepEqual(findCompanionPosition({ width: 900, height: 650, obstacles: 'invalid' }), { x: 394, y: 261 });
});

function fixture() {
  const node = (rect, { hidden = false, own = false, control = false, css = {}, parent = null } = {}) => ({
    hidden, parentElement: parent, css, own, control, getBoundingClientRect: () => rect,
    closest: selector => selector.includes('companion-root') && (own || hidden) ? {} : null,
    contains(other) { for (let cursor = other.parentElement; cursor; cursor = cursor.parentElement) if (cursor === this) return true; return false; },
    matches: () => control,
  });
  const journal = node(box(200, 100, 700, 600));
  const nodes = [];
  journal.querySelectorAll = () => nodes;
  const view = { innerWidth: 900, innerHeight: 650, getComputedStyle: value => value.css };
  return { node, journal, nodes, view };
}

test('obstacles are local to the journal and clipped to actual scroll and viewport bounds', () => {
  const { node, journal, nodes, view } = fixture();
  const scroll = node(box(220, 140, 600, 350), { parent: journal, css: { overflowX: 'auto', overflowY: 'auto' } });
  nodes.push(node(box(180, 400, 800, 300), { parent: scroll }));
  nodes.push(node(box(220, 0, 200, 30), { parent: scroll }));
  assert.deepEqual(collectCompanionObstacles(journal, view), [{ left: 20, top: 300, right: 620, bottom: 390, weight: 1 }]);
});

test('the companion, hidden content and duplicate text descendants are ignored while controls remain protected', () => {
  const { node, journal, nodes, view } = fixture();
  const card = node(box(260, 180, 200, 160), { parent: journal });
  nodes.push(card, node(box(280, 200, 160, 90), { parent: card }));
  nodes.push(node(box(280, 300, 100, 25), { parent: card, control: true }));
  nodes.push(node(box(500, 200, 112, 128), { own: true }));
  nodes.push(node(box(500, 200, 120, 120), { hidden: true }));
  nodes.push(node(box(500, 200, 120, 120), { css: { display: 'none' } }));
  nodes.push(node(box(500, 200, 120, 120), { css: { opacity: '0' } }));
  const invisible = node(box(500, 200, 120, 120), { parent: journal, css: { visibility: 'hidden' } });
  nodes.push(node(box(500, 200, 120, 120), { parent: invisible }));
  assert.deepEqual(collectCompanionObstacles(journal, view), [
    { left: 60, top: 80, right: 260, bottom: 240, weight: 1 },
    { left: 80, top: 200, right: 180, bottom: 225, weight: 3 },
  ]);
});

test('a DOM-free host can omit obstacle discovery without disabling the companion', () => {
  assert.deepEqual(collectCompanionObstacles({ getBoundingClientRect: () => box(0, 0, 400, 600) }, {}), []);
});

test('transparent Todo-style editors protect their painted text while the blank row width and divider stay available', () => {
  const {node,journal,view}=fixture();
  const editor=node(box(260,350,600,32),{parent:journal,control:true,css:{backgroundColor:'rgba(0, 0, 0, 0)',boxShadow:'none',font:'12px sans-serif'}});editor.value='Short task';
  journal.ownerDocument={createElement:()=>({getContext:()=>({measureText:text=>({width:text.length*8})})})};
  journal.querySelectorAll=selector=>{assert.equal(selector.includes('section[aria-label]'),false);assert.equal(selector.includes('[role="separator"]'),false);return [editor];};
  const obstacles=collectCompanionObstacles(journal,view);
  assert.deepEqual(obstacles,[{left:60,top:250,right:146,bottom:282,weight:3}]);
  editor.css.borderBottomWidth='1px';editor.css.borderBottomColor='rgb(80, 80, 80)';
  assert.equal(collectCompanionObstacles(journal,view)[0].right,660,'a visibly underlined editing field keeps its full interaction footprint');
  editor.css.borderBottomWidth='0px';editor.value='';assert.deepEqual(collectCompanionObstacles(journal,view),[],'an empty unpainted editor does not occupy the blank Todo row');
  view.document={activeElement:editor};assert.equal(collectCompanionObstacles(journal,view)[0].right,660,'even an empty focused editor keeps its full interaction footprint');
});

test('the illustrated bottom-right pocket beats the old strip above Todo, including boundary distance and a reserved conversation',()=>{
  const score=position=>{
    const x=position.x-18,y=position.y-18;
    return Math.min(x,example.width-x-148,y,example.height-y-164,...exampleObstacles.map(b=>Math.hypot(Math.max(b.left-x-148,x-b.right,0),Math.max(b.top-y-164,y-b.bottom,0))));
  };
  const position=findCompanionPosition({...example,chatWidth:300,visibleChatWidth:0,preferred:example.oldPoint,obstacles:exampleObstacles});
  assert.ok(score(example.requestedPoint)>score(example.oldPoint)+40,'the owner\'s illustrated pocket is demonstrably more isolated');
  assert.ok(score(position)>=score(example.requestedPoint)-.5,'the new result is at least as isolated as the illustrated alternative');
  assert.ok(position.x>900&&position.y>560,'the result is in the lower-right open neighborhood');
  assert.equal(exampleObstacles.some(b=>overlaps(position,b,{width:448})),false,'opening the reserved conversation cannot cover actual content');
  assert.ok(position.x-18+448<=example.width-24);
});

test('clearance continues improving past 64 pixels and balances content against all four boundaries',()=>{
  const obstacles=[box(0,0,1800,200)];
  const position=findCompanionPosition({width:1800,height:1200,obstacles});
  const top=position.y-18,bottom=top+164;
  assert.ok(top-200>400&&1200-bottom>400,'there is no fixed 64px stopping distance');
  assert.ok(Math.abs(top-200-(1200-bottom))<1.5,'content distance and bottom-edge distance are balanced within the bounded search precision');
});
