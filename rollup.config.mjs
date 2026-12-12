/**
 * Copyright (c) 2021 Jo Shinonome
 *
 * This software is released under the MIT License.
 * https://opensource.org/licenses/MIT
 */

import { transformAsync } from '@babel/core';
import terser from '@rollup/plugin-terser';

export default {
  input: 'src/index.js',
  external: ['buffer', 'events', 'net', 'tls', 'apache-arrow'],
  output: {
    file: 'chilin.min.js',
    format: 'cjs',
    name: 'chilin',
    compact: true
  },
  plugins: [
    {
      name: 'babel',
      transform(code, id) {
        return transformAsync(code, {
          filename: id,
          caller: { name: 'rollup', supportsStaticESM: true },
          sourceMaps: true,
        });
      },
    },
    terser()
  ]
};
