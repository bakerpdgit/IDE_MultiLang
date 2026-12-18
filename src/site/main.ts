/** The standalone MultiCoder site: a header, the IDE filling the page, and a theme switch. */
import './site.css';
import { mountIDE } from '../ide';
import { autocompleteOn, header, initTheme, onAutocomplete, onTraceSteps, traceSteps } from './chrome';

const holder = document.createElement('main');
holder.className = 'site-ide';
const theme = initTheme((t) => ide.setTheme(t));
document.body.append(header('ide'), holder);
const ide = mountIDE(holder, { problemId: 'solo', theme, traceMaxSteps: traceSteps(), autocomplete: autocompleteOn() });
onTraceSteps((n) => ide.setTraceMaxSteps(n));
onAutocomplete((on) => ide.setAutocomplete(on));

// For the end-to-end tests and the curious: the same handle an embedding page gets.
(window as unknown as { multicoder: typeof ide }).multicoder = ide;
