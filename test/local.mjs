import assert from 'node:assert/strict'
const url='http://127.0.0.1:3100'
assert.match(await (await fetch(url)).text(),/Run delivery/)
assert.equal((await fetch(url+'/run',{method:'POST'})).status,403)
const run=await fetch(url+'/run',{method:'POST',headers:{'X-Tomato-Local':'1'}})
const output=await run.text()
console.log(output)
assert.match(output,/PLACED.*\nPayment verified.*\nACCEPTED\nREADY.*\nNearest rider.*\nAssigned.*\nPICKED_UP\n.*PICKED_UP.*\nDELIVERED\n$/)

