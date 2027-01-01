// Страницы программы: вход в Кофеманию и подключение ассистента.

export const escape = (value) => String(value).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const style = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: light-dark(#f4f3ef, #191918); color: light-dark(#1a1a18, #f3f2ec); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  main { width: 100%; max-width: 420px; padding: 28px; border-radius: 16px; background: light-dark(#fff, #242422); border: 1px solid light-dark(#e2e0d8, #3a3936); }
  h1 { margin: 0 0 12px; font-size: 22px; line-height: 1.25; text-wrap: balance; }
  p { margin: 0 0 16px; overflow-wrap: anywhere; text-wrap: pretty; }
  label { display: block; margin-bottom: 6px; font-weight: 500; }
  input { width: 100%; padding: 12px; border-radius: 10px; border: 1px solid light-dark(#c9c6bb, #55534d); background: transparent; color: inherit; font: inherit; }
  button { width: 100%; margin-top: 16px; padding: 12px; border: 0; border-radius: 10px; background: light-dark(#1a1a18, #f3f2ec); color: light-dark(#fff, #1a1a18); font: inherit; font-weight: 500; cursor: pointer; }
  :focus-visible { outline: 2px solid light-dark(#2b6cd4, #7fb0ff); outline-offset: 2px; }
  .error { color: light-dark(#a32d2d, #f09595); }
  .wide { max-width: 480px; }
  ol { margin: 0 0 20px; padding: 0; list-style: none; counter-reset: step; }
  li { position: relative; margin-bottom: 18px; padding-left: 40px; counter-increment: step; }
  li::before { content: counter(step); position: absolute; left: 0; top: -1px; display: grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; border: 1px solid light-dark(#c9c6bb, #55534d); font-size: 14px; font-weight: 500; }
  li p { margin-bottom: 10px; }
  .chip { display: inline-block; width: auto; margin: 0; padding: 8px 14px; border: 1px solid light-dark(#c9c6bb, #55534d); border-radius: 10px; background: light-dark(#f4f3ef, #2f2f2c); color: inherit; font-size: 15px; font-weight: 500; text-decoration: none; cursor: pointer; }
  a.chip { cursor: grab; }
  #state { margin: 0; color: light-dark(#5f5e5a, #b6b4ac); }
  details { margin-top: 16px; }
  summary { cursor: pointer; color: light-dark(#5f5e5a, #b6b4ac); }
  details label { margin-top: 14px; }`;

export const page = (title, body) => `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(title)}</title><style>${style}</style></head>
<body><main><h1>${escape(title)}</h1>${body}</main></body></html>`;
