// People standing in the scene as flat cut-outs that turn (about the vertical only) to face the camera.
// They are drawn in the scene's opaque pass and write depth; the splats test depth but do not write it, so
// splats in front of a person cover them and splats behind are hidden. Names, blocking paths and the plan
// view stay 2D (design.js drawPerson).
import { Entity, StandardMaterial, Texture, Color, PIXELFORMAT_SRGBA8, CULLFACE_NONE } from 'playcanvas';

const TW = 128, TH = 256;                         // texture: x −0.25…0.25, y −1…0 of the person's height

/** shapes: { m, f } right halves of the outline (design.js); visible(): draw them this frame? */
export function createPeople3d({ app, getCam, shapes, visible }) {
  const items = new Map();                         // person id -> { ent, quad, mat, tex, look, feet }

  function paint(p) {
    const c = document.createElement('canvas'); c.width = TW; c.height = TH;
    const g = c.getContext('2d');
    g.setTransform(TH, 0, 0, TH, TW / 2, TH);       // 1 = their height, feet at the bottom middle
    g.beginPath();
    g.arc(0, -0.915, 0.07, 0, 7);
    const half = p.sex === 'f' ? shapes.f : shapes.m;
    g.moveTo(-half[0][0], half[0][1]);
    for (const [x, y] of half) g.lineTo(x, y);
    for (const [x, y] of [...half].reverse()) g.lineTo(-x, y);
    g.closePath();
    g.fillStyle = p.color; g.fill();
    g.strokeStyle = 'rgba(0,0,0,.55)'; g.lineWidth = 2 / TH; g.stroke();
    return c;
  }

  function make(p) {
    const tex = new Texture(app.graphicsDevice, { name: 'person', width: TW, height: TH, format: PIXELFORMAT_SRGBA8, mipmaps: true });
    const mat = new StandardMaterial();
    mat.useLighting = false; mat.useSkybox = false; mat.useFog = false;
    mat.diffuse = new Color(0, 0, 0); mat.emissive = new Color(1, 1, 1); mat.emissiveMap = tex;
    mat.opacityMap = tex; mat.opacityMapChannel = 'a'; mat.alphaTest = 0.5;   // a cut-out: stays in the opaque pass
    mat.cull = CULLFACE_NONE;
    const ent = new Entity('person'), quad = new Entity('person-quad');
    quad.addComponent('render', { type: 'plane', castShadows: false, receiveShadows: false });
    quad.render.material = mat;
    quad.setLocalEulerAngles(90, 0, 0);            // the plane (facing +Y) stands up, facing +Z
    ent.addChild(quad);
    app.root.addChild(ent);
    return { ent, quad, mat, tex, look: '', feet: [0, 0, 0] };
  }

  function drop(id) {
    const it = items.get(id);
    it.ent.destroy(); it.mat.destroy(); it.tex.destroy();
    items.delete(id);
  }

  /** Match the cut-outs to the people list; scale = metres per scene unit. */
  function sync(people, scale) {
    let changed = false;
    for (const id of items.keys()) if (!people.some((p) => p.id === id)) { drop(id); changed = true; }
    for (const p of people) {
      const feet = p.path[p.at];
      if (!feet) continue;
      let it = items.get(p.id);
      if (!it) { it = make(p); items.set(p.id, it); }
      const look = p.color + p.sex;
      if (it.look !== look) { it.tex.setSource(paint(p)); it.look = look; changed = true; }
      const h = p.h / scale, key = `${feet}|${h}`;
      if (it.key !== key) {
        it.key = key; it.feet = feet;
        it.ent.setPosition(feet[0], feet[1], feet[2]);
        it.quad.setLocalScale(h * TW / TH, 1, h);
        it.quad.setLocalPosition(0, h / 2, 0);
        changed = true;
      }
    }
    if (changed) app.renderNextFrame = true;
  }

  // just before each render (on screen or a shot picture): show or hide, and turn to the camera
  app.on('prerender', () => {
    const on = visible(), cam = getCam();
    for (const it of items.values()) {
      it.ent.enabled = on;
      if (!on || !cam) continue;
      const c = cam.getPosition();
      it.ent.setEulerAngles(0, Math.atan2(c.x - it.feet[0], c.z - it.feet[2]) * 180 / Math.PI, 0);
    }
  });

  return { sync };
}
