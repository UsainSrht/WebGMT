// Runs the same scripts in our shell and in the real bash and compares what they print. Skipped where bash is missing.
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runShell, type ShellRuntime } from '../src/lib/shell'
import { memoryVfs } from './memvfs'

const FILES: Record<string, string> = {
  'pts.txt': '1 2 a\n3 4 b\n5 6 c\n10 1 a\n-2 7 b\n',
  'eq.csv': 'id,lon,lat,mag\n1,30.5,40.1,5.2\n2,29.0,39.5,6.1\n3,31.2,41.0,4.4\n',
  'sub/one.dat': 'one\n', 'sub/two.dat': 'two\n', 'sub/three.txt': 'three\n',
  'words.txt': 'the quick brown fox\njumps over\n\nthe lazy dog\nthe end\n',
}

const CASES: [string, string][] = [
  ['if / elif / else', 'x=5\nif [ $x -gt 10 ]; then echo big\nelif [ $x -gt 3 ]; then echo mid\nelse echo small; fi'],
  ['if with command status', 'if grep -q fox words.txt; then echo yes; fi; if ! grep -q cat words.txt\nthen\n echo no cat\nfi'],
  ['while with arithmetic', 'i=0; while [ $i -lt 4 ]; do echo $i; i=$((i+1)); done; until (( i == 0 )); do ((i--)); done; echo $i'],
  ['c-style for', 'for ((i=0; i<10; i+=3)); do echo -n "$i "; done; echo'],
  ['for over glob and ranges', 'for f in sub/*.dat; do echo $f; done; for i in {1..3} {a,b}x {05..07}; do echo $i; done'],
  ['break / continue', 'for i in 1 2 3 4 5; do [ $i = 2 ] && continue; [ $i = 4 ] && break; echo $i; done; for a in 1 2; do for b in 1 2 3; do if [ $b = 2 ]; then continue 2; fi; echo $a$b; done; done'],
  ['case', 'for f in a.txt b.nc c.grd 7 x; do case $f in *.txt) echo text;; *.nc|*.grd) echo grid;; [0-9]) echo digit;; *) echo other;; esac; done'],
  ['functions, local, return', 'add() { local a=$1 b=$2; echo $((a+b)); return 3; }\nfunction hi { echo "hi $1 ($#)"; }\nadd 2 3; echo $?; hi there x; a=1; f() { a=2; }; f; echo $a'],
  ['parameter expansion', 'f=path/to/file.tar.gz; echo ${f##*/} ${f%.*} ${f%%.*} ${f#*/} ${#f} ${f/to/TO} ${f//a/A} ${f:5:2} ${f: -2} ${u:-def} ${f:+set} ${u:=now} $u ${f^^} ${f/%gz/zip}'],
  ['positional parameters', 'set -- a "b c" d; echo $# $1 "$2"; for x in "$@"; do echo "[$x]"; done; for x in $*; do echo "<$x>"; done; shift; echo $1 "$*"'],
  ['arrays', 'a=(x "y z" w); echo ${a[1]} ${#a[@]} "${a[@]}"; a+=(q); a[5]=t; for e in "${a[@]}"; do echo "$e"; done; echo ${!a[0]} >/dev/null; echo ${a[-1]}; b=($(seq 3)); echo ${b[2]}'],
  ['quoting', `echo "a  b" a  b 'single $x' "q\\"q" \\$x "tick \`echo t\`" $'tab\\tx' "" x"$(echo "in  ner")"y`],
  ['word splitting', 'v="a  b c"; echo $v; echo "$v"; set -- $v; echo $#; IFS=,; w="1,2,,4"; set -- $w; echo $# $3 $4'],
  ['arithmetic', 'echo $((7/2)) $((7%3)) $((2**10)) $((-7/2)) $((1<2 && 3>2)) $((5 & 3 | 8)) $((x=4, x*2)) $x $((x++ + ++x)) $x $((0x1f)) $((1?2:3)) $(( (1+2)*3 ))'],
  ['heredocs', 'x=5; cat << EOF\nv=$x ${x}5 $((x+1)) `echo b` \\$x\nEOF\ncat << "EOF"\nraw $x\nEOF\ncat <<-EOF\n\ttabbed\n\tEOF\ncat <<< "here $x"'],
  ['redirects', 'echo a > t.txt; echo b >> t.txt; cat < t.txt; { echo c; echo d; } > t.txt; cat t.txt; ls nofile 2>/dev/null; echo $?; echo err >&2 2>/dev/null; (echo o; ls nofile) > all.txt 2>&1; wc -l < all.txt'],
  ['pipes and loops', 'cat pts.txt | while read x y n; do echo "$n:$((x+y))"; done; while read -r l; do echo "[$l]"; done < words.txt'],
  ['read with IFS', 'while IFS=, read -r id lon lat mag; do echo "$lat/$lon m$mag"; done < eq.csv; IFS=: read a b <<< "1:2:3"; echo $a $b; read a b c <<< " x  y  z w "; echo "$c"'],
  ['subshell and cd', 'x=1; (x=2; cd sub; ls); echo $x; ls *.csv; cd sub && ls *.dat && cd ..; ls *.txt | head -2'],
  ['and / or / not', 'true && echo a || echo b; false && echo a || echo b; ! false && echo c; [ -f pts.txt -a -d sub ] && echo both; [[ -f nope || pts.txt == p*.txt ]] && echo m; [[ "abc" =~ b(.) ]] && echo ${BASH_REMATCH[1]}'],
  ['command substitution', 'n=$(wc -l < pts.txt); echo $((n*2)); echo "$(for i in 1 2; do echo $i; done)"; x=$(false); echo $?; echo $(cat words.txt)'],
  ['printf', `printf "%5.2f|%-5s|%03d\\n" 3.14159 ab 7; printf "%s\\n" a b c; printf "%d %s\\n" 1 a 2 b; printf '%e %g %x %%\\n' 12345.678 0.0001 255; printf "%s-%s\\n" a`],
  ['awk programs', `awk 'function f(a,b){return a*b} {s+=f($1,$2)} END{print s}' pts.txt; awk -F, 'NR>1{print $2,$3; n++} END{print n}' eq.csv; awk '/quick/,/lazy/{print NR": "$0}' words.txt; awk '{a[$3]+=$1} END{for(k in a) print k, a[k]}' pts.txt | sort`],
  ['awk features', `awk 'BEGIN{while((getline l < "pts.txt")>0) n++; print n; split("a:b:c",p,":"); print p[2]; s="aXbX"; gsub(/X/,"-",s); print s; print substr("hello",2,3), index("hello","l"), length("abc"); if(match("foo123",/[0-9]+/)) print RSTART,RLENGTH; do{i++}while(i<3); print i; printf("%s %c\\n","x",65); print 1e6, 0.1+0.2, 100000*10, 1/3; print -3%2, 2^3, 2**3; x["a","b"]=1; for(k in x){split(k,q,SUBSEP); print q[1] q[2]}; print toupper("ab") tolower("CD")}'`],
  ['awk output', `awk '{print $1 > ("out_" $3 ".txt")}' pts.txt; cat out_a.txt; awk '{print $1 | "sort -n"}' pts.txt; awk 'BEGIN{OFS="-"}{$1=$1; print}' pts.txt; awk 'NR==FNR{a[$1]=1;next} ($1 in a)' pts.txt pts.txt | wc -l; awk -v v=7 'BEGIN{print v+1; exit 4}'; echo $?`],
  ['sed', `sed 's/the/THE/g' words.txt; sed -n '2,3p' words.txt; sed '/^$/d;s/\\(quick\\) \\(brown\\)/\\2 \\1/' words.txt; sed -E 's/([a-z]+) ([a-z]+)/\\2 \\1/' words.txt; sed -n '$p' words.txt; sed '1i\\\ntop' pts.txt | head -2; sed -e 1d -e '2,$s/ /,/' pts.txt; sed '/fox/!d' words.txt; sed 's|/|_|;y/abc/ABC/' pts.txt`],
  ['sort / uniq', 'sort pts.txt; sort -n pts.txt; sort -k3,3 -k1,1nr pts.txt; sort -t, -k4 -gr eq.csv; cut -d" " -f3 pts.txt | sort | uniq -c; cut -d" " -f3 pts.txt | sort -u; sort -rn pts.txt | head -1'],
  ['cut / paste / tr', 'cut -d, -f2,3 eq.csv; cut -c1-3 words.txt; paste -d" " pts.txt pts.txt | head -1; seq 6 | paste - - -; seq 3 | paste -sd,; echo Hello | tr a-z A-Z; echo "a  b" | tr -s " "; echo a,b | tr , "\\n"; echo "x1y2" | tr -d 0-9'],
  ['head / tail / wc / tac', 'head -2 pts.txt; tail -2 pts.txt; tail -n +4 pts.txt; head -n -3 pts.txt; wc -l pts.txt; wc -w < words.txt; tac pts.txt | head -1; head -c 5 words.txt; echo'],
  ['grep', 'grep -c the words.txt; grep -n the words.txt; grep -v the words.txt; grep -E "fox|dog" words.txt; grep -o "[a-z]*o[a-z]*" words.txt; grep -i QUICK words.txt; grep "^$" words.txt | wc -l; grep -A1 fox words.txt; grep one sub/*.dat; grep -w the words.txt | wc -l'],
  ['files', 'mkdir -p d/e; touch d/e/f; cp pts.txt d; mv d/pts.txt d/q.txt; ls d; rm -r d/e; ls d; [ -e d/e ] || echo gone; basename /a/b.txt .txt; dirname /a/b.txt; ls sub/*.{dat,txt}; rmdir d 2>/dev/null || echo full'],
  ['expr, let, bc-free math', 'expr 3 + 4 \\* 2; expr abc : "a\\(.\\)"; let "a = 3 * 4" b=a+1; echo $a $b; expr 5 \\> 3'],
  ['seq', 'seq 3; seq 0 0.5 2; seq -w 8 10; seq -s, 1 4; seq 5 -2 1; seq -f "%03g" 2'],
  ['set -e', 'set -e; false || echo ok; if false; then :; fi; echo before; false; echo never'],
  ['exit in subshell, trap', 'trap "echo bye" EXIT; (exit 3); echo $?; exit 2'],
  ['eval, source', 'v=x; eval "$v=9"; echo $x; echo "z=\\$((x+1)); echo in \\$1" > inc.sh; . ./inc.sh arg; echo $z; bash -c "echo sub \\$0 \\$1" n m; echo "echo \\$1 \\$#" > s.sh; bash s.sh p q'],
  ['date', 'date -u -d "2020-02-28 + 2 days" +%Y-%m-%d; date -u -d @86400 +%F_%T; date -u -d "2021-03-04 05:06:07" "+%j %y %b %e %H"'],
  ['comments and continuations', 'echo a \\\n  b # comment\n# full line\necho "x # not"; echo a#b'],
  ['xargs, tee, find', 'echo a b c | xargs -n1 echo item; seq 3 | xargs -I{} echo "<{}>"; echo t | tee tt.txt; cat tt.txt; find sub -name "*.dat" | sort'],
  ['diff', 'cp pts.txt p2.txt; diff pts.txt p2.txt && echo same; echo new >> p2.txt; sed -i 1d p2.txt; diff pts.txt p2.txt; echo $?'],
  ['getopts', 'f() { while getopts "a:bc" o; do case $o in a) echo "a=$OPTARG";; b) echo b;; esac; done; shift $((OPTIND-1)); echo rest $1; }; f -b -a 5 file'],
  ['nested quotes in substitution', 'x="a b"; y="$(echo "$x" | sed "s/a/\'q\'/")"; echo "$y"; echo "$(echo ")" )"'],
  ['env for a command', 'export A=1; B=2; bash -c \'echo "$A[$B]"\'; B=3 bash -c \'echo $B\'; echo $B'],
]

let bash = 'bash'
try { if (!/GNU bash/.test(execFileSync(bash, ['--version']).toString())) throw new Error() } catch { console.log('bash tests skipped: no bash found'); process.exit(0) }

let failed = 0
// starting bash takes most of the time, so the scripts run side by side
const reference = CASES.map(([, script]) => new Promise<string>((done) => {
  const dir = mkdtempSync(join(tmpdir(), 'webgmt-bash-'))
  mkdirSync(join(dir, 'sub'))
  for (const [n, t] of Object.entries(FILES)) writeFileSync(join(dir, n), t)
  execFile(bash, ['-c', script], { cwd: dir, env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } }, (_e, stdout) => { rmSync(dir, { recursive: true, force: true }); done(stdout) }).stdin!.end()
}))
for (const [k, [name, script]] of CASES.entries()) {
  const want = await reference[k]
  const out: string[] = [], err: string[] = []
  const rt: ShellRuntime = { vfs: memoryVfs(FILES), gmt: async () => ({ status: 0, stdout: new Uint8Array() }), log: (s, t) => { (s === 'stdout' ? out : err).push(t) } }
  let got: string
  try { await runShell(script, rt); got = out.map((l) => l + '\n').join('') } catch (e) { got = 'CRASH ' + (e as Error).stack }
  if (got !== want.replace(/\r/g, '') && got !== want + '\n') {
    failed++
    const a = got.split('\n'), b = want.split('\n'), i = a.findIndex((l, k) => l !== b[k])
    console.log(`FAIL ${name}: line ${i + 1}\n  ours: ${JSON.stringify(a.slice(i, i + 3))}\n  bash: ${JSON.stringify(b.slice(i, i + 3))}${err.length ? '\n  messages: ' + err.slice(0, 2).join(' | ') : ''}`)
  }
}
console.log(`bash: ${CASES.length - failed}/${CASES.length} scripts print the same as bash`)
if (failed) process.exit(1)
