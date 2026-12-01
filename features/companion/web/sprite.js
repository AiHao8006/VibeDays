const namespace = 'http://www.w3.org/2000/svg';
const emotions = ['idle', 'happy', 'concerned', 'thinking'];
const defaultFrames = Array.from({ length: 4 }, () => ({ bounds: [0, 0, 1, 1], centerX: .5 }));

/** One scale per character, optical horizontal center and a common foot line. */
export function spriteGeometry(framing, emotion = 'idle') {
  const frames = framing?.frames || defaultFrames, cellSize = framing?.cellSize || 1;
  const index = Math.max(0, emotions.indexOf(emotion));
  const halfWidth = Math.max(...frames.map(frame => Math.max(frame.centerX - frame.bounds[0], frame.bounds[2] - frame.centerX)));
  const height = Math.max(...frames.map(frame => frame.bounds[3] - frame.bounds[1]));
  const scale = Math.min(50 / halfWidth, 116 / height);
  const { bounds, centerX } = frames[index];
  return { left: 56 - centerX * scale, top: 122 - bounds[3] * scale, size: cellSize * scale, frame: index, bounds, centerX, baseline: 122, scale };
}

/** Both chooser and pet display the same square cell through this SVG viewport. */
export function createCompanionSprite(document, { className = 'companion-sprite' } = {}) {
  const make = (tag, cls) => {
    const node = document.createElementNS ? document.createElementNS(namespace, tag) : document.createElement(tag);
    if (cls) { node.setAttribute('class', cls); if (!document.createElementNS) node.className = cls; }
    return node;
  };
  const node = make('svg', className), frame = make('svg', 'companion-sprite-frame'), image = make('image', 'companion-sprite-image');
  node.setAttribute('viewBox', '0 0 112 128'); node.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  node.setAttribute('aria-hidden', 'true'); node.setAttribute('focusable', 'false');
  frame.setAttribute('overflow', 'hidden'); frame.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  image.setAttribute('x', '0'); image.setAttribute('y', '0'); image.setAttribute('width', '2'); image.setAttribute('height', '2');
  frame.append(image); node.append(frame);
  let character, emotion = 'idle';
  function render() {
    const geometry = spriteGeometry(character?.framing, emotion);
    node.dataset.emotion = emotion;
    frame.setAttribute('x', String(geometry.left)); frame.setAttribute('y', String(geometry.top));
    frame.setAttribute('width', String(geometry.size)); frame.setAttribute('height', String(geometry.size));
    frame.setAttribute('viewBox', `${geometry.frame % 2} ${Math.floor(geometry.frame / 2)} 1 1`);
  }
  return {
    node,
    setCharacter(value) {
      character = value;
      image.setAttribute('href', value?.sprite || '/extensions/companion/characters/gpt/character.png');
      render();
    },
    setEmotion(value) { emotion = emotions.includes(value) ? value : 'idle'; render(); },
  };
}
