import { randomInt } from 'node:crypto';

const segmentPaths = ['M2 1h10', 'M13 2v10', 'M13 14v10', 'M2 25h10',
  'M1 14v10', 'M1 2v10', 'M2 13h10'];
const digits = ['012345', '12', '01643', '01236', '5612', '05623', '056432', '012', '0123456', '012356'];

export function renderDigitCaptcha(code) {
  const glyphs = [...code].map((digit, index) => {
    const path = [...digits[Number(digit)]].map(segment => segmentPaths[Number(segment)]).join(' ');
    return `<path d="${path}" transform="translate(${9 + index * 24} ${randomInt(9, 15)}) rotate(${randomInt(-12, 13)} 7 13)"/>`;
  });
  const noise = Array.from({ length: 14 }, () =>
    `<line x1="${randomInt(130)}" y1="${randomInt(45)}" x2="${randomInt(130)}" y2="${randomInt(45)}"/>`
  );
  return `<svg width="130" height="45" viewBox="0 0 130 45" role="img" aria-label="Fem siffror">
    <rect width="130" height="45" fill="#fff"/>
    <g stroke="#bbb">${noise.join('')}</g>
    <g fill="none" stroke="#222" stroke-width="2.5" stroke-linecap="round">${glyphs.join('')}</g>
  </svg>`;
}
