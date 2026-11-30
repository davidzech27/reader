/** Offline placeholder art: small generated SVGs as data URIs (no network, no binary assets). */

const uri = (svg: string) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg.replace(/\s+/g, ' ').trim());

/** A calm sea with a harmonic swell — used as the long-form article's lead image. */
export function seaScene(w = 1600, h = 1000): string {
  const wave = (y: number, amp: number, len: number, phase: number) => {
    let d = `M0 ${y}`;
    for (let x = 0; x <= w; x += 20) d += ` L${x} ${(y + Math.sin((x / len) * Math.PI * 2 + phase) * amp).toFixed(1)}`;
    return d + ` L${w} ${h} L0 ${h} Z`;
  };
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#e9dcc6"/><stop offset=".55" stop-color="#f3e7d2"/><stop offset="1" stop-color="#f6ecdb"/></linearGradient>
      <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#5f8a8b"/><stop offset="1" stop-color="#1f3d4a"/></linearGradient>
    </defs>
    <rect width="${w}" height="${h}" fill="url(#sky)"/>
    <circle cx="${w * 0.72}" cy="${h * 0.3}" r="${h * 0.11}" fill="#c9543b" opacity=".88"/>
    <path d="M${w * 0.08} ${h * 0.56} l${w * 0.05} -${h * 0.2} l${w * 0.012} 0 l${w * 0.05} ${h * 0.2} Z" fill="#2c2a28"/>
    <rect x="${w * 0.127}" y="${h * 0.325}" width="${w * 0.018}" height="${h * 0.04}" fill="#2c2a28"/>
    <path d="${wave(h * 0.56, 7, 520, 0)}" fill="url(#sea)"/>
    <path d="${wave(h * 0.66, 12, 700, 1.3)}" fill="#1f3d4a" opacity=".55"/>
    <path d="${wave(h * 0.78, 16, 940, 2.4)}" fill="#14262f" opacity=".6"/>
  </svg>`);
}

/** A brass-and-pulleys diagram: wheels strung on one wire. */
export function machineDiagram(w = 1400, h = 800): string {
  const wheels: string[] = [];
  const n = 7;
  let wire = '';
  for (let i = 0; i < n; i++) {
    const cx = w * (0.12 + (i * 0.76) / (n - 1));
    const up = i % 2 === 0;
    const cy = up ? h * 0.33 : h * 0.67;
    const r = h * (0.07 + ((i * 37) % 5) * 0.012);
    wheels.push(`<circle cx="${cx.toFixed(0)}" cy="${cy.toFixed(0)}" r="${r.toFixed(0)}" fill="none" stroke="#7a5a2b" stroke-width="5"/>
      <circle cx="${cx.toFixed(0)}" cy="${cy.toFixed(0)}" r="6" fill="#7a5a2b"/>
      <line x1="${cx.toFixed(0)}" y1="${cy.toFixed(0)}" x2="${(cx + r * 0.7).toFixed(0)}" y2="${(cy - r * 0.7).toFixed(0)}" stroke="#7a5a2b" stroke-width="3"/>`);
    wire += `${i === 0 ? 'M' : 'L'}${cx.toFixed(0)} ${(up ? cy - r : cy + r).toFixed(0)} `;
  }
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="#efe6d4"/>
    <g stroke="#d9cdb4" stroke-width="1">${Array.from({ length: 13 }, (_, i) => `<line x1="0" x2="${w}" y1="${(i + 1) * (h / 14)}" y2="${(i + 1) * (h / 14)}"/>`).join('')}</g>
    <path d="${wire}" fill="none" stroke="#a3231f" stroke-width="3" stroke-linejoin="round"/>
    ${wheels.join('')}
    <path d="M${w * 0.9} ${h * 0.33} L${w * 0.95} ${h * 0.33} L${w * 0.95} ${h * 0.8}" fill="none" stroke="#a3231f" stroke-width="3"/>
    <rect x="${w * 0.935}" y="${h * 0.8}" width="${w * 0.03}" height="${h * 0.05}" fill="#2c2a28"/>
  </svg>`);
}

/** Small portrait-ish plate (tests the "small image" path). */
export function portrait(w = 240, h = 300): string {
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="#d8ccb6"/>
    <circle cx="${w / 2}" cy="${h * 0.4}" r="${w * 0.2}" fill="#3a3530"/>
    <path d="M${w * 0.14} ${h} C${w * 0.14} ${h * 0.62} ${w * 0.86} ${h * 0.62} ${w * 0.86} ${h} Z" fill="#3a3530"/>
  </svg>`);
}

/** Dark frame-time chart for the dark fixture. */
export function frameChart(w = 1600, h = 900): string {
  let bars = '';
  const n = 64;
  for (let i = 0; i < n; i++) {
    const v = 0.18 + 0.1 * Math.abs(Math.sin(i * 1.7)) + (i % 17 === 9 ? 0.5 : 0) + (i % 23 === 4 ? 0.28 : 0);
    const bh = v * h * 0.72;
    const hot = v > 0.42;
    bars += `<rect x="${(w * 0.06 + (i * w * 0.88) / n).toFixed(1)}" y="${(h * 0.86 - bh).toFixed(1)}" width="${((w * 0.88) / n - 6).toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${hot ? '#ff7a59' : '#5eead4'}" opacity="${hot ? 1 : 0.75}"/>`;
  }
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
    <rect width="${w}" height="${h}" fill="#151922"/>
    <line x1="${w * 0.06}" x2="${w * 0.94}" y1="${h * 0.54}" y2="${h * 0.54}" stroke="#e6e8ee" stroke-opacity=".35" stroke-dasharray="10 10" stroke-width="2"/>
    <text x="${w * 0.06}" y="${h * 0.515}" fill="#e6e8ee" fill-opacity=".6" font-family="monospace" font-size="30">16.6 ms</text>
    ${bars}
    <line x1="${w * 0.06}" x2="${w * 0.94}" y1="${h * 0.86}" y2="${h * 0.86}" stroke="#e6e8ee" stroke-opacity=".5" stroke-width="2"/>
  </svg>`);
}

/** Video poster for the dark fixture. */
export function poster(w = 1280, h = 720): string {
  return uri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}">
    <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#1c2230"/><stop offset="1" stop-color="#0b0d12"/></linearGradient></defs>
    <rect width="${w}" height="${h}" fill="url(#g)"/>
    <g fill="none" stroke="#5eead4" stroke-width="3" opacity=".8">
      <rect x="${w * 0.2}" y="${h * 0.22}" width="${w * 0.6}" height="${h * 0.56}" rx="14"/>
      <path d="M${w * 0.2} ${h * 0.36} H${w * 0.8} M${w * 0.38} ${h * 0.36} V${h * 0.78}"/>
    </g>
    <text x="${w / 2}" y="${h * 0.9}" text-anchor="middle" fill="#e6e8ee" fill-opacity=".7" font-family="sans-serif" font-size="30">Layer borders, before and after</text>
  </svg>`);
}

/** A self-contained interactive iframe (works offline): drag to change the moon's pull on a tide curve. */
export function tideWidget(): string {
  const html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;height:100%;background:#f4ecdc;font:13px system-ui,sans-serif;color:#2c2a28;overflow:hidden}
canvas{display:block;width:100%;height:100%}#l{position:absolute;left:14px;top:12px;letter-spacing:.08em;text-transform:uppercase;font-size:11px;opacity:.7}
#b{position:absolute;right:12px;top:8px;display:flex;gap:6px}button{font:inherit;padding:5px 10px;border-radius:14px;border:1px solid #2c2a2833;background:#fffaf0;color:inherit}
button[aria-pressed=true]{background:#2c2a28;color:#fffaf0}</style>
<div id="l">Predicted height · 48 h</div><div id="b"><button data-k="0" aria-pressed="true">M2</button><button data-k="1" aria-pressed="true">S2</button><button data-k="2" aria-pressed="true">K1</button></div><canvas id="c"></canvas>
<script>
var c=document.getElementById('c'),x=c.getContext('2d'),on=[1,1,1],K=[[1,12.42,0],[.46,12,1],[.58,23.93,2.2]],t0=0;
function draw(){var w=c.width=c.clientWidth*2,h=c.height=c.clientHeight*2;x.clearRect(0,0,w,h);x.strokeStyle='#2c2a2822';x.lineWidth=2;
for(var g=1;g<4;g++){x.beginPath();x.moveTo(0,h*g/4);x.lineTo(w,h*g/4);x.stroke()}
x.strokeStyle='#a3231f';x.lineWidth=5;x.lineJoin='round';x.beginPath();
for(var i=0;i<=w;i+=6){var hr=i/w*48+t0,y=0;for(var k=0;k<3;k++)if(on[k])y+=K[k][0]*Math.cos(2*Math.PI*hr/K[k][1]+K[k][2]);
var py=h*.56-y*h*.17;i?x.lineTo(i,py):x.moveTo(i,py)}x.stroke();t0+=.02;requestAnimationFrame(draw)}
document.getElementById('b').onclick=function(e){var k=e.target.dataset.k;if(k==null)return;on[k]=on[k]?0:1;e.target.setAttribute('aria-pressed',!!on[k])};draw();
</script>`;
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

/** One second of a soft 220 Hz tone as a WAV data URI, so the audio embed has something real to play. */
export function toneWav(seconds = 1.5, hz = 220): string {
  const rate = 8000;
  const n = Math.floor(rate * seconds);
  const bytes = new Uint8Array(44 + n);
  const dv = new DataView(bytes.buffer);
  const str = (o: number, s: string) => { for (let i = 0; i < s.length; i++) bytes[o + i] = s.charCodeAt(i); };
  str(0, 'RIFF'); dv.setUint32(4, 36 + n, true); str(8, 'WAVEfmt ');
  dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
  dv.setUint32(24, rate, true); dv.setUint32(28, rate, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
  str(36, 'data'); dv.setUint32(40, n, true);
  for (let i = 0; i < n; i++) {
    const env = Math.min(1, i / 400, (n - i) / 2000);
    bytes[44 + i] = 128 + Math.round(Math.sin((i / rate) * hz * Math.PI * 2) * 40 * env);
  }
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return 'data:audio/wav;base64,' + btoa(bin);
}
