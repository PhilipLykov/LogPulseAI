from pathlib import Path
import subprocess,json,sys,tempfile
here=Path(__file__).parent
base=here
temp=tempfile.TemporaryDirectory(prefix='logpulse-collector-check-')
test=Path(temp.name)
(test/'enrich.lua').write_bytes((base/'docker-enrich.lua').read_bytes().replace(b'\r',b''))
parser=(base/'parsers.conf').read_text(encoding='utf-8')
(test/'parsers.conf').write_text(parser[parser.index('[MULTILINE_PARSER]'):],encoding='utf-8',newline='\n')
(test/'events.txt').write_text('{"time":"2026-12-19T16:30:01.212Z","level":"error","message":"first","status":503,"path":"/a"}\n{"time":"2026-12-19T16:30:01.932Z","level":"warn","message":"second","status":404,"path":"/b"}\nERROR: failure\n  at sample:1\nINFO: exit\nstandalone lower case\n',encoding='utf8',newline='\n')
(test/'main.conf').write_text('''[SERVICE]
    Parsers_File /sample/parsers.conf
    Flush 1
    Log_Level error
    Grace 1
[INPUT]
    Name tail
    Tag test
    Path /sample/events.txt
    Read_From_Head True
    Exit_On_Eof True
    Key message
[FILTER]
    Name record_modifier
    Match test
    Record log_path /var/lib/docker/containers/abcdef0123456789/example.log
[FILTER]
    Name multiline
    Match test
    multiline.key_content message
    multiline.parser docker_app_multiline
[FILTER]
    Name lua
    Match test
    script /sample/enrich.lua
    call enrich_docker
[OUTPUT]
    Name stdout
    Match *
    Format json_lines
''',encoding='utf-8',newline='\n')
r=subprocess.run(['docker','run','--rm','--network','none','--read-only','--mount','type=bind,src='+str(test)+',dst=/sample,readonly',sys.argv[1] if len(sys.argv)>1 else 'fluent/fluent-bit@sha256:eea52a2acac36efb36a1c19b14adce3b739ac2fe75aaa1a2cb6947a314db4caa','-c','/sample/main.conf'],capture_output=True,text=True,timeout=35)
if r.returncode:
    sys.exit(r.stderr[-800:])
rows=[json.loads(line) for line in r.stdout.splitlines() if line.startswith('{')]
assert len(rows)==5, rows
for i,(level,status,path) in enumerate([('error',503,'/a'),('warning',404,'/b')]):
    assert rows[i]['program']=='abcdef012345', rows
    assert rows[i]['severity']==level, rows
    body=json.loads(rows[i]['message'])
    assert body['status']==status and body['path']==path, rows
assert rows[2]['message']=='ERROR: failure\n  at sample:1', rows
assert rows[3]['message']=='INFO: exit', rows
assert rows[4]['message']=='standalone lower case', rows
print('PASS: two separate HTTP events, correct severity, status, path and program, intact stack and separate INFO and lowercase entries')
temp.cleanup()
