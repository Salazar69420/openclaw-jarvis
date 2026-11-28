# Pull the inline <script> code out of an HTML page so node --check can test it. Usage: python3 page_js.py page.html out.js
import re, sys
h = open(sys.argv[1], encoding='utf-8').read()
open(sys.argv[2], 'w', encoding='utf-8').write('\n;\n'.join(re.findall(r'<script>([\s\S]*?)</script>', h)))
