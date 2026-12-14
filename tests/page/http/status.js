// page: /pages/order.html?status=404
// A document that the server answers with an error status is not loaded
// (docs/compatibility.md: a browser would show the body of the answer).
console.log('ran after a page that did not load');
__runner.quit(0);
