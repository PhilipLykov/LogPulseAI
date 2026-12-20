import test from 'node:test';
import assert from 'node:assert/strict';
import {extraReference} from './outcomes.mjs';

const full={event:'unhandled_exception',errno:28,summary:'The service encountered an unexpected error. error: OSError; storage is full (errno 28)'};
const archive={event:'archive_fault',error_errno:28,retained:true,
  summary:'The archive worker could not finish its operation; unsent data is retained. Archive working storage is full'};
const daemon={event:'service_health_transition',message:'FAULT: daemon failure (exit-code)',
  summary:'Worker: Needs attention: daemon failure (exit-code)'};
test('extra labels require the matching outcome, not just a keyword or severity',()=>{
  for(const [event,expected] of [[full,'exceptionFull'],[archive,'archiveFull'],[daemon,'exitedDaemon']]){
    assert.equal(extraReference('- - '+JSON.stringify(event)),expected);
    for(const changes of [{resolved:true},{success:true},{recovered:true},{simulated:true},
        {summary:'example '+event.summary},{event:'other'}])
      assert.equal(extraReference(JSON.stringify({...event,...changes})),undefined);
  }
  for(const event of [{...full,errno:5},{...full,error_errno:12},{...archive,retained:false},
    {...archive,error_errno:'28'},{...daemon,message:'ok'}])assert.equal(extraReference(JSON.stringify(event)),undefined);
  for(const raw of ['{}','{','null','storage full',JSON.stringify({...full,huge:'a'.repeat(16500)})])assert.equal(extraReference(raw),undefined);
});
test('a restart remains ambiguous even if the previous state mentioned recovery',()=>{
  assert.equal(extraReference(JSON.stringify({...daemon,message:'systemd restarted the daemon 1 time(s); inspect its journal'})), 'restartUncertain');
});
