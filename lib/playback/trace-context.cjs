const {createHash}=require('node:crypto');

function targetTraceId({sessionId,generation}){
  return createHash('sha256').update(JSON.stringify([sessionId,generation])).digest('hex');
}

module.exports={targetTraceId};
