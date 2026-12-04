import './site.css';
import { header, initTheme } from './chrome';

initTheme();
document.body.prepend(header('help'));

// The code samples name this site's own address, wherever it is deployed.
const site = new URL('./', location.href).href;
for (const el of document.querySelectorAll<HTMLElement>('[data-site]')) el.textContent = site;
