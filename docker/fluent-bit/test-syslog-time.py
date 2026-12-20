from pathlib import Path
import json,subprocess,tempfile
with tempfile.TemporaryDirectory(prefix='logpulse-rfc3164-') as tmp:
    p=Path(tmp)
    (p/'parsers.conf').write_bytes((Path(__file__).parent/'parsers.conf').read_bytes().replace(b'\r',b''))
    (p/'syslog.txt').write_text('<14>Dec 19 19:25:11 Test1 app[123]: observed\n<14>Jul  2 12:15:42 Test2 app[500]: summer\n',encoding='utf8',newline='\n')
    (p/'main.conf').write_text('''[SERVICE]
    Parsers_File /sample/parsers.conf
    Flush 1
    Log_Level error
    Grace 1
[INPUT]
    Name tail
    Tag syslog.tcp
    Path /sample/syslog.txt
    Read_From_Head True
    Exit_On_Eof True
    Parser syslog-rfc3164
[FILTER]
    Name record_modifier
    Match *
    Record collector fluent-bit
[OUTPUT]
    Name stdout
    Match *
    Format json_lines
    Json_Date_Key timestamp
    Json_Date_Format iso8601
''',encoding='utf8',newline='\n')
    run=subprocess.run(['docker','run','--rm','--network','none','--read-only','--env','TZ=Europe/Chisinau','--mount','type=bind,src='+str(p)+',dst=/sample,readonly','fluent/fluent-bit:4.2.2','-c','/sample/main.conf'],text=True,capture_output=True,timeout=35)
    if run.returncode:raise RuntimeError(run.stderr[-500:])
    rows=[json.loads(l) for l in run.stdout.splitlines() if l.startswith('{')]
    assert len(rows)==2 and all(r.get('collector')=='fluent-bit' for r in rows)
    for row,wall,stamp in zip(rows,['Dec 19 19:25:11','Jul  2 12:15:42'],['12-19T19:25:11','07-02T12:15:42']):
        assert row.get('time')==wall and row['timestamp'][5:19]==stamp and row['timestamp'].endswith('Z'),row
    print('PASS: RFC 3164 original local clock and unconverted UTC wrapper reproduced on 4.2.2')
