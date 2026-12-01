// Anonymized geometry from the two owner-provided examples. No diary text,
// project names, screenshots or personal records are copied into this fixture.
const box = (left, top, width, height, weight = 1) => ({ left, top, right: left + width, bottom: top + height, weight });
export const layout = {
  width: 1532, height: 832,
  cards: [
    ...[96,353,1120,1376].map(x=>box(x,66,224,103)),
    ...[96,353,608,1120].map(x=>box(x,222,224,103)),
    ...[96,353,608,864].map(x=>box(x,378,224,103)),
  ],
  todo: [410,320,560,360,510].map((width,at)=>box(130,680+29*at,width,18,3)),
  controls: [...[170,427,684,939].map(x=>box(x,508,8,8,3)),box(1460,75,44,495,3)],
  oldPoint: { x: 994, y: 507 },
  requestedPoint: { x: 978, y: 612 },
};
export const obstacles = [...layout.cards,...layout.todo,...layout.controls];
