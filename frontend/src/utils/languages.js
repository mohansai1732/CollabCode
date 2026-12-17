/** Monaco editor language id and templates */
export const LANGUAGE_OPTIONS = [
  {
    id: 'javascript',
    label: 'JavaScript',
    ext: 'js',
    template: `// JavaScript (Node.js)
console.log("Hello from JavaScript!");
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
    label: 'Python',
    ext: 'py',
    template: `# Python 3
print("Hello from Python!")
`,
  },
  {
    id: 'c',
    label: 'C (GCC)',
    ext: 'c',
    template: `#include <stdio.h>

int main() {
    printf("Hello from C!\\n");
    return 0;
}
`,
  },
  {
    id: 'cpp',
    label: 'C++ (G++)',
    ext: 'cpp',
    template: `#include <iostream>

int main() {
    std::cout << "Hello from C++!" << std::endl;
    return 0;
}
`,
  },
  {
    id: 'java',
    label: 'Java (OpenJDK)',
    ext: 'java',
    template: `public class Main {
    public static void main(String[] args) {
        System.out.println("Hello from Java!");
    }
}
`,
  },
  {
    id: 'typescript',
    label: 'TypeScript',
    ext: 'ts',
    template: `// TypeScript
const greet = (name: string): string => \`Hello, \${name}!\`;
console.log(greet("CollabCode"));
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