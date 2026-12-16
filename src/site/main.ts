/** The standalone MultiCoder site: a header, the IDE filling the page, and a theme switch. */
import './site.css';
import { mountIDE } from '../ide';
import { header, initTheme, onTraceSteps, traceSteps } from './chrome';

const holder = document.createElement('main');
holder.className = 'site-ide';
const theme = initTheme((t) => ide.setTheme(t));
document.body.append(header('ide'), holder);
const ide = mountIDE(holder, { problemId: 'solo', theme, traceMaxSteps: traceSteps() });
onTraceSteps((n) => ide.setTraceMaxSteps(n));

// For the end-to-end tests and the curious: the same handle an embedding page gets.
(window as unknown as { multicoder: typeof ide }).multicoder = ide;
