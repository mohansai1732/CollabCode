/** Monaco editor language id and templates */
export const LANGUAGE_OPTIONS = [
  {
    id: 'javascript',
    label: 'JavaScript (Node 22)',
    ext: 'js',
    template: `console.log("hello world");

// Your code goes here
`,
  },
  {
    id: 'react',
    label: 'React (JSX)',
    ext: 'jsx',
    template: `import { useState } from 'react';

export default function App() {
  const [count, setCount] = useState(0);

  return (
    <div>
      <h1>Hello from React!</h1>
      <p>Count: {count}</p>
    </div>
  );
}
`,
  },
  {
    id: 'python',
    label: 'Python 3.12',
    ext: 'py',
    template: `print("hello world")

# Your code goes here
`,
  },
  {
    id: 'c',
    label: 'C (GCC 13)',
    ext: 'c',
    template: `#include <stdio.h>

int main() {
    printf("hello world");

    // Your code goes here

    return 0;
}
`,
  },
  {
    id: 'cpp',
    label: 'C++ (G++ 13 / C++23)',
    ext: 'cpp',
    template: `#include <bits/stdc++.h>
using namespace std;

int main() {
    cout << "hello world";

    // Your code goes here

    return 0;
}
`,
  },
  {
    id: 'java',
    label: 'Java (OpenJDK 21)',
    ext: 'java',
    template: `public class Main {
    public static void main(String[] args) {
        System.out.println("hello world");

        // Your code goes here
    }
}
`,
  },
  {
    id: 'typescript',
    label: 'TypeScript (Node 22)',
    ext: 'ts',
    template: `const message: string = "hello world";
console.log(message);

// Your code goes here
`,
  },
  {
    id: 'css',
    label: 'CSS',
    ext: 'css',
    template: `/* Stylesheet */
body {
  font-family: system-ui, sans-serif;
}
`,
  },
  {
    id: 'json',
    label: 'JSON',
    ext: 'json',
    template: `{
  "name": "collabcode-react-app"
}
`,
  },
  {
    id: 'text',
    label: 'Plain Text',
    ext: 'txt',
    template: '',
  },
];

export function getLanguageOption(monacoId) {
  return LANGUAGE_OPTIONS.find(({ id }) => id === monacoId) ?? LANGUAGE_OPTIONS[0];
}

export function getLanguageBoilerplate(langId) {
  const normalized = langId === 'tsx' || langId === 'jsx' ? 'react' : langId;
  const option = LANGUAGE_OPTIONS.find(({ id }) => id === normalized);
  return option?.template || '';
}
