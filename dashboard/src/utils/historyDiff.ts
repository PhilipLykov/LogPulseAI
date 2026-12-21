// Comparison is for visual inspection only. Use the server's character edit
// distance for matching. Highlight token changes without squaring log length.
export interface Segment { kind: 'same' | 'removed' | 'added'; text: string }

function separate(value: string) {
  return value.match(/[\p{L}\p{M}_]+|\p{N}+|\s+|./gu) ?? [];
}

export function differences(reference: string, sample: string): Segment[] {
  if (reference === sample) return [{kind:'same',text:reference}];
  const result: Segment[] = [];
  function push(kind: Segment['kind'], text: string) {
    if (!text) return;
    const prev=result.at(-1);
    if (prev?.kind===kind) prev.text+=text;
    else result.push({kind,text});
  }
  // Very long messages get one replacement range, preserving code points.
  const long = reference.length + sample.length > 16384;
  const a=long ? Array.from(reference) : separate(reference);
  const b=long ? Array.from(sample) : separate(sample);
  let left=0, n=a.length, m=b.length;
  while (left<n && left<m && a[left]===b[left]) left++;
  while (n>left && m>left && a[n-1]===b[m-1]) { n--; m--; }
  push('same',a.slice(0,left).join(''));
  const rows=n-left+1, width=m-left+1;
  if (long || rows*width>60000) {
    push('removed',a.slice(left,n).join(''));
    push('added',b.slice(left,m).join(''));
  } else {
    // Longest common subsequence of tokens in the changed span.
    const table=new Uint16Array(rows*width);
    for (let i=rows-2;i>=0;i--) {
      for (let j=width-2;j>=0;j--) {
        const k=i*width+j;
        table[k]=a[left+i]===b[left+j] ? table[k+width+1]+1 : Math.max(table[k+1],table[k+width]);
      }
    }
    let i=left, j=left;
    while (i<n || j<m) {
      const k=(i-left)*width+j-left;
      if (i<n && j<m && a[i]===b[j]) {push('same',a[i++]);j++;}
      else if (i<n && (j===m || table[k+width]>=table[k+1])) push('removed',a[i++]);
      else push('added',b[j++]);
    }
  }
  push('same',a.slice(n).join(''));
  return result;
}
