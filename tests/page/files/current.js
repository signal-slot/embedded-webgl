// Notes which element runs it and in which state of the document.
(seen.current ??= []).push(`${document.currentScript.id} ${document.readyState}`);
