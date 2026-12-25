# 第三方组件声明

密语 CipherTalk 的运行时不需要安装任何 npm 依赖。唯一打包进来的第三方代码是用于生成邀请二维码的库：

## qrcode-generator 2.0.4

- 文件：`public/vendor/qrcode.mjs`（原样引入，未修改）
- 项目：<https://github.com/kazuhikoarase/qrcode-generator>
- 版权：Copyright (c) 2009 Kazuhiko Arase
- 许可：MIT License

```text
The MIT License (MIT)

Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

“QR Code” is a registered trademark of DENSO WAVE INCORPORATED.

除此之外：

- 界面图标全部为本项目手写的内联 SVG；
- 字体使用访问者设备上的系统字体，不加载任何远程字体；
- 开发/测试用的 Playwright、Chromium 不属于运行时依赖，也不随应用分发。
