const S=require('./speech.js'),sherpa=require('sherpa-onnx-node');
(async()=>{await S.init();
 for(const t of ['Good evening, sir. The weather today is mild, with a high of fourteen degrees.','Your first meeting starts at nine thirty. Shall I remind you at nine?']){
  const all=[];for(const s of S.sentences(t)) all.push(await S.synth(s));
  const n=all.reduce((x,a)=>x+a.samples.length,0),j=new Float32Array(n);let o=0;for(const a of all){j.set(a.samples,o);o+=a.samples.length}
  console.log((n/all[0].sampleRate).toFixed(2)+'s |', await S.transcribe(new sherpa.LinearResampler(all[0].sampleRate,16000).resample(j,true)));
 }})();
