import "./coast-scene.css";

export function CoastScene() {
  return (
    <svg className="coast-scene" aria-hidden="true" focusable="false" viewBox="0 -600 1440 1230">
      <defs>
        <linearGradient id="coast-beam-reach" gradientUnits="userSpaceOnUse" x1="700" x2="1000">
          <stop offset="0" stopOpacity="0" />
          <stop offset="1" />
        </linearGradient>
        <mask
          id="coast-beam-fade"
          className="coast-scene-fade"
          maskUnits="userSpaceOnUse"
          x="-400"
          y="-700"
          width="1900"
          height="1400"
        >
          <rect fill="url(#coast-beam-reach)" x="-400" y="-700" width="1900" height="1400" />
        </mask>
        <path
          id="coast-tree"
          d="M0-100l-10 29 5-2-12 26 8-3-14 24 10-3-15 24 25-4v13h6V-9l22 3-12-21 9 4-14-28 9 5-12-28 5 4z"
        />
        <path id="coast-gull" d="M-24-8Q-7-8 0 0 10-9 25-7 7-3 0 6-8-3-24-8" />
        <clipPath id="coast-disc">
          <circle cx="1172" cy="245" r="157" />
        </clipPath>
        <pattern
          id="coast-hatch"
          width="7"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(-35)"
        >
          <path d="M0 0V6" stroke="var(--scene-foam)" strokeWidth="2" />
        </pattern>
        <pattern
          id="coast-shadow"
          width="5"
          height="6"
          patternUnits="userSpaceOnUse"
          patternTransform="rotate(25)"
        >
          <path d="M0 0V6" stroke="var(--scene-ink)" strokeWidth="2" />
        </pattern>
        <g id="coast-cabin">
          <path fill="var(--scene-beam)" d="M0 0v-32l20-19 19 19v32z" />
          <path fill="var(--scene-ink)" d="M39 0v-32h32V0M15 0v-20h10V0M5-28h7v8H5z" />
          <path fill="var(--scene-sun)" d="M-6-30l25-25h35l23 25H38L19-49 0-30z" />
          <path fill="var(--scene-glass)" d="M46-22h7v10h-7zM60-22h7v10h-7z" />
        </g>
      </defs>
      <g clipPath="url(#coast-disc)">
        <path fill="var(--scene-sun)" d="M995 70h350v350H995z" />
        <path d="M1025 301h322" stroke="var(--scene-sky)" strokeWidth="0.8" />
        <path d="M1025 308h322" stroke="var(--scene-sky)" strokeWidth="1.08" />
        <path d="M1025 315h322" stroke="var(--scene-sky)" strokeWidth="1.36" />
        <path d="M1025 322h322" stroke="var(--scene-sky)" strokeWidth="1.64" />
        <path d="M1025 329h322" stroke="var(--scene-sky)" strokeWidth="1.92" />
        <path d="M1025 336h322" stroke="var(--scene-sky)" strokeWidth="2.2" />
        <path d="M1025 343h322" stroke="var(--scene-sky)" strokeWidth="2.48" />
        <path d="M1025 350h322" stroke="var(--scene-sky)" strokeWidth="2.76" />
        <path d="M1025 357h322" stroke="var(--scene-sky)" strokeWidth="3.04" />
        <path d="M1025 364h322" stroke="var(--scene-sky)" strokeWidth="3.32" />
        <path d="M1025 371h322" stroke="var(--scene-sky)" strokeWidth="3.6" />
        <path d="M1025 378h322" stroke="var(--scene-sky)" strokeWidth="3.88" />
        <path d="M1025 385h322" stroke="var(--scene-sky)" strokeWidth="4.16" />
        <path d="M1025 392h322" stroke="var(--scene-sky)" strokeWidth="4.44" />
        <path d="M1025 399h322" stroke="var(--scene-sky)" strokeWidth="4.72" />
        <path d="M1025 406h322" stroke="var(--scene-sky)" strokeWidth="5" />
      </g>
      <g mask="url(#coast-beam-fade)">
        <g className="coast-scene-light">
          <path fill="var(--scene-beam)" d="M1093 167L-250-254V-114L1093 180z" />
          <path fill="var(--scene-sky)" d="M1090 172L-250-234V-172z" />
          <path fill="var(--scene-beam)" d="M1088 181L546 76l251 54z" />
        </g>
      </g>
      <path
        fill="var(--scene-back)"
        d="M0 442l58-15 48 6 34-4 51 14 53-7 69 14 84-3 38-13 25 5 43-17 26 10 66-17 47 5 62-35 17 2 76-48 34 16 25-4 20 1 42-41 13 2 23-19 53 43 48 13 93 56 64 58H0z"
      />
      <path
        fill="var(--scene-foam)"
        d="M728 381l69-42 35 16 19-1-34 7-14-10-18 14 4-11zm135-23 55-47 13 2 23-19 40 34-36-20 8 13-24-6-30 21 8-14z"
      />
      <path
        fill="var(--scene-far)"
        d="M322 462l76-14 55 6 57-13 59 5 21-11 49 1 51-25 70-12 57-17 21-16 20 10 27-13 17 5 25-14 94 26 89 84z"
      />
      <path
        fill="var(--scene-coast)"
        d="M532 463l43-8 72-4 46-10 19-10 25-7 17-8 21 2 22-12 76 14 31 19 73 24z"
      />
      <path fill="var(--scene-back)" d="M0 416l37 10 18-4 71 15 16-2 77 17 51 1 47 10H0z" />
      <path fill="var(--scene-coast)" d="M0 431l26 9 37 4 30 3 60 11 24 4H0z" />
      <path fill="var(--scene-sea)" d="M0 462h1440v168H0z" />
      <path
        fill="var(--scene-foam)"
        d="M0 463h1154l-314 10-321-5-49 5-279-2zM48 499l456-10-128 8-271 6zm404 21 346-8-30 7-308 5zM2 600l11 -1 -3 4h-11z"
      />
      <path
        fill="var(--scene-coast)"
        d="M454 586l13 -1 -4 2h-13zM1228 512l76 -1 -21 3h-76zM1091 627l15 -1 -5 6h-15zM1183 561l37 -1 -10 1h-37zM932 477l88 -1 -24 1h-88zM878 620l59 -1 -16 5h-59zM506 599l23 -1 -7 3h-23zM601 606l42 -1 -12 2h-42zM563 569l51 -1 -14 2h-51zM520 539l9 -1 -3 3h-9zM1371 629l33 -1 -9 4h-33zM765 535l20 -1 -6 2h-20zM492 549l10 -1 -3 1h-10zM699 602l72 -1 -20 2h-72zM124 488l56 -1 -16 1h-56zM1072 565l34 -1 -10 2h-34zM42 562l52 -1 -15 3h-52zM780 529l70 -1 -19 2h-70zM796 543l56 -1 -16 1h-56zM850 538l15 -1 -5 1h-15zM739 602l21 -1 -6 4h-21zM368 488l67 -1 -19 1h-67zM1413 594l41 -1 -12 6h-41zM492 605l48 -1 -13 6h-48zM722 613l25 -1 -7 4h-25zM594 526l25 -1 -7 1h-25zM757 498l84 -1 -23 1h-84zM1239 519l10 -1 -3 3h-10zM373 503l79 -1 -22 1h-79zM1114 598l32 -1 -9 5h-32zM993 498l27 -1 -8 2h-27zM1062 534l77 -1 -21 3h-77zM1266 587l27 -1 -8 5h-27zM826 611l26 -1 -8 1h-26zM47 474l36 -1 -10 1h-36zM925 479l60 -1 -17 2h-60zM1377 580l42 -1 -12 4h-42zM1250 591l65 -1 -18 5h-65zM80 475l74 -1 -20 1h-74zM245 599l31 -1 -9 4h-31zM706 618l84 -1 -23 5h-84zM380 609l51 -1 -14 2h-51zM81 471l68 -1 -19 1h-68zM959 541l85 -1 -23 2h-85zM658 504l80 -1 -22 1h-80zM1175 497l24 -1 -7 1h-24zM157 569l75 -1 -21 3h-75zM979 513l58 -1 -16 2h-58zM570 559l56 -1 -16 1h-56zM849 470l76 -1 -21 1h-76zM1356 532l83 -1 -23 4h-83zM710 478l38 -1 -11 1h-38zM470 624l69 -1 -19 7h-69zM1020 599l22 -1 -6 5h-22zM1126 568l25 -1 -7 4h-25zM235 548l39 -1 -11 2h-39zM320 568l25 -1 -7 1h-25zM378 511l54 -1 -15 1h-54zM937 629l88 -1 -24 6h-88zM912 521l9 -1 -3 2h-9zM882 541l83 -1 -23 3h-83zM326 513l84 -1 -23 1h-84zM1014 516l89 -1 -25 3h-89zM697 555l73 -1 -20 3h-73zM1431 567l45 -1 -13 4h-45zM1045 597l36 -1 -10 4h-36zM475 491l59 -1 -16 2h-59zM358 599l59 -1 -16 2h-59zM270 583l9 -1 -3 3h-9z"
      />
      <path
        fill="var(--scene-sky)"
        d="M1023 501l26 -1 -8 1h-26zM533 491l76 -1 -21 2h-76zM607 559l20 -1 -6 4h-20zM552 619l29 -1 -8 4h-29zM36 513l68 -1 -19 3h-68zM644 488l63 -1 -18 1h-63zM1110 573l22 -1 -6 2h-22zM355 498l34 -1 -10 2h-34zM1140 497l88 -1 -24 2h-88zM570 525l78 -1 -22 3h-78zM1026 479l28 -1 -8 1h-28zM1342 545l51 -1 -14 3h-51zM361 610l87 -1 -24 2h-87zM822 577l69 -1 -19 4h-69zM70 506l24 -1 -7 1h-24zM770 542l17 -1 -5 2h-17zM21 622l24 -1 -7 7h-24zM95 582l48 -1 -13 2h-48zM1390 561l45 -1 -13 3h-45zM848 490l25 -1 -7 2h-25zM241 572l27 -1 -8 3h-27zM346 538l23 -1 -7 4h-23zM573 577l19 -1 -6 4h-19zM1297 468l12 -1 -4 1h-12zM1287 514l53 -1 -15 2h-53zM181 580l75 -1 -21 5h-75zM155 581l29 -1 -8 3h-29zM766 582l57 -1 -16 4h-57zM662 623l45 -1 -13 4h-45zM1119 603l8 -1 -3 1h-8zM273 481l56 -1 -16 1h-56zM557 574l78 -1 -22 1h-78zM1356 557l59 -1 -16 5h-59zM611 534l54 -1 -15 2h-54zM484 572l35 -1 -10 3h-35zM623 528l61 -1 -17 3h-61zM798 583l39 -1 -11 5h-39zM655 503l29 -1 -8 3h-29zM526 496l7 -1 -2 2h-7zM1407 549l80 -1 -22 2h-80zM1387 625l82 -1 -23 4h-82zM1128 503l72 -1 -20 1h-72zM1075 624l19 -1 -6 2h-19zM78 517l52 -1 -15 1h-52zM776 468l63 -1 -18 1h-63zM192 568l28 -1 -8 2h-28zM253 547l55 -1 -15 1h-55zM1126 606l80 -1 -22 4h-80zM76 587l81 -1 -22 2h-81zM566 617l51 -1 -14 4h-51zM788 545l51 -1 -14 1h-51zM765 501l89 -1 -25 1h-89zM633 477l44 -1 -12 1h-44zM949 498l54 -1 -15 2h-54zM1000 581l64 -1 -18 1h-64z"
      />
      <path
        fill="var(--scene-foam)"
        d="M512 492l49 -1 -14 2h-49zM257 630l51 -1 -14 6h-51zM1369 544l21 -1 -6 3h-21zM477 550l35 -1 -10 4h-35zM575 520l50 -1 -14 3h-50zM889 519l7 -1 -2 2h-7zM1424 619l35 -1 -10 4h-35zM1090 589l67 -1 -19 3h-67zM900 468l32 -1 -9 1h-32zM736 487l33 -1 -9 2h-33zM1226 507l48 -1 -13 2h-48zM1434 578l63 -1 -18 2h-63zM543 607l54 -1 -15 5h-54zM687 524l84 -1 -23 2h-84zM1199 512l72 -1 -20 3h-72zM80 611l78 -1 -22 3h-78zM548 550l50 -1 -14 3h-50zM901 482l15 -1 -5 1h-15zM322 551l85 -1 -23 4h-85zM664 558l30 -1 -9 4h-30zM434 570l63 -1 -18 2h-63zM671 621l23 -1 -7 6h-23zM137 503l43 -1 -12 1h-43zM1152 546l88 -1 -24 4h-88zM888 612l43 -1 -12 3h-43zM119 578l22 -1 -6 2h-22zM1321 484l83 -1 -23 1h-83zM388 533l88 -1 -24 3h-88zM721 490l14 -1 -4 2h-14zM293 626l65 -1 -18 4h-65zM256 487l19 -1 -6 1h-19zM224 507l39 -1 -11 2h-39zM1076 612l12 -1 -4 5h-12zM1159 473l47 -1 -13 1h-47zM1136 491l13 -1 -4 2h-13zM1089 516l68 -1 -19 2h-68zM453 612l16 -1 -5 5h-16zM273 586l55 -1 -15 4h-55zM391 570l12 -1 -4 3h-12zM881 539l83 -1 -23 3h-83zM1340 542l42 -1 -12 4h-42zM500 524l86 -1 -24 2h-86zM1270 541l10 -1 -3 3h-10zM1451 614l39 -1 -11 7h-39zM490 552l74 -1 -20 4h-74zM477 592l83 -1 -23 3h-83zM1256 495l62 -1 -17 1h-62zM1415 565l45 -1 -13 3h-45zM289 545l55 -1 -15 3h-55zM401 546l35 -1 -10 2h-35zM1389 625l40 -1 -11 7h-40zM133 565l45 -1 -13 2h-45zM1276 486l42 -1 -12 2h-42zM1266 578l25 -1 -7 4h-25zM1345 574l15 -1 -5 2h-15zM96 618l18 -1 -5 7h-18zM154 511l74 -1 -20 2h-74zM879 596l47 -1 -13 3h-47zM825 495l88 -1 -24 2h-88zM597 629l48 -1 -13 3h-48zM54 616l53 -1 -15 6h-53zM1376 602l79 -1 -22 4h-79zM748 517l23 -1 -7 2h-23zM273 520l50 -1 -14 1h-50zM500 602l56 -1 -16 3h-56zM662 552l38 -1 -11 3h-38zM1167 578l58 -1 -16 5h-58zM342 573l62 -1 -17 2h-62zM621 606l56 -1 -16 6h-56zM1322 616l17 -1 -5 4h-17zM561 598l79 -1 -22 6h-79zM1435 547l88 -1 -24 2h-88zM714 566l60 -1 -17 3h-60zM1359 474l89 -1 -25 1h-89zM1409 585l74 -1 -20 4h-74zM1401 539l85 -1 -23 2h-85zM953 491l63 -1 -18 2h-63zM329 483l80 -1 -22 2h-80zM1235 515l14 -1 -4 1h-14zM444 515l46 -1 -13 3h-46zM1362 527l76 -1 -21 3h-76zM627 592l72 -1 -20 2h-72zM507 624l75 -1 -21 3h-75zM194 604l58 -1 -16 6h-58zM547 556l70 -1 -19 2h-70zM378 529l84 -1 -23 2h-84zM1408 519l12 -1 -4 2h-12z"
      />
      <path
        fill="var(--scene-far)"
        d="M1218 617l13 -1 -4 4h-13zM17 511l43 -1 -12 1h-43zM649 543l15 -1 -5 4h-15zM662 513l72 -1 -20 1h-72zM1439 487l18 -1 -5 2h-18zM148 474l47 -1 -13 1h-47zM232 549l69 -1 -19 3h-69zM1077 568l43 -1 -12 4h-43zM145 611l44 -1 -12 7h-44zM358 495l77 -1 -21 1h-77zM208 559l73 -1 -20 4h-73zM345 520l38 -1 -11 2h-38zM897 581l21 -1 -6 4h-21zM43 560l71 -1 -20 3h-71zM531 550l29 -1 -8 2h-29zM670 477l66 -1 -18 1h-66zM219 589l54 -1 -15 5h-54zM1051 581l37 -1 -10 5h-37zM1082 533l39 -1 -11 3h-39zM1005 605l38 -1 -11 5h-38zM285 601l28 -1 -8 3h-28zM980 601l41 -1 -12 3h-41zM261 538l66 -1 -18 3h-66zM1026 526l37 -1 -10 2h-37zM852 537l55 -1 -15 2h-55zM431 504l18 -1 -5 2h-18zM129 489l46 -1 -13 1h-46zM1305 501l31 -1 -9 2h-31zM1123 497l89 -1 -25 1h-89zM442 509l42 -1 -12 2h-42zM35 585l52 -1 -15 5h-52zM207 558l44 -1 -12 2h-44z"
      />
      <path
        fill="var(--scene-coast)"
        d="M1202 560l26 -1 -8 1h-26zM0 541l166 4-72 6H0zm176 41 358-7-201 14-123 1zm431-62 128-6 80-2-43 12zM0 603l277-9-43 9 279-2-237 17-276 6zM473 630l95-18 137-4 95-18 90 40z"
      />
      <path
        fill="var(--scene-foam)"
        d="M5 555l359-11-174 10zm397 15 114-14 222 1-67 8-153-2zM0 618l279-16-28 9z"
      />
      <g fill="var(--scene-rock)">
        <path d="M227 545l28-9 21-2 10-8 23 1 21 13 33 6zM494 494l32-9 19 1 15 8zM592 550l46-18 39-3 16 12 36 10zM0 585l34-13 59 6 23 7z" />
      </g>
      <g className="coast-scene-gulls">
        <use
          transform="translate(694 236) rotate(-11) scale(0.925)"
          fill="var(--scene-coast)"
          href="#coast-gull"
        />
        <use
          transform="translate(749 264) rotate(13) scale(0.575)"
          fill="var(--scene-coast)"
          href="#coast-gull"
        />
        <use
          transform="translate(775 196) rotate(7) scale(0.5)"
          fill="var(--scene-coast)"
          href="#coast-gull"
        />
        <use
          transform="translate(875 284) rotate(-18) scale(0.775)"
          fill="var(--scene-coast)"
          href="#coast-gull"
        />
        <use
          transform="translate(831 311) rotate(6) scale(0.45)"
          fill="var(--scene-coast)"
          href="#coast-gull"
        />
      </g>
      <path fill="var(--scene-coast)" d="M1220 414l104-101 116-37v170z" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1303 371) scale(0.66)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1435 357) scale(1.04)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1219 394) scale(0.33)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1329 363) scale(0.5)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1396 349) scale(1.04)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1439 339) scale(1.26)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1252 382) scale(0.68)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1413 355) scale(0.77)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1417 356) scale(1.17)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1302 383) scale(0.61)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1347 365) scale(0.95)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1265 376) scale(0.36)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1223 402) scale(0.34)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1376 371) scale(0.98)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1304 368) scale(0.87)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1208 387) scale(0.49)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1358 375) scale(0.89)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1348 368) scale(1.03)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1336 377) scale(0.76)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1316 375) scale(0.6)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1267 388) scale(0.57)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1254 383) scale(0.59)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1331 364) scale(0.5)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1414 354) scale(0.96)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1292 384) scale(0.69)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1386 364) scale(0.66)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1274 373) scale(0.36)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1276 382) scale(0.81)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1345 379) scale(1.01)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1187 391) scale(0.64)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1315 383) scale(0.8)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1483 344) scale(1.04)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1318 383) scale(0.99)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1334 363) scale(0.68)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1477 335) scale(1.35)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1240 396) scale(0.71)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1188 411) scale(0.57)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1267 385) scale(0.77)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1297 381) scale(0.73)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1378 358) scale(0.98)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1445 341) scale(1.21)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1379 364) scale(1.03)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1208 397) scale(0.46)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1276 385) scale(0.5)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1310 375) scale(0.59)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1425 347) scale(0.93)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1421 359) scale(0.99)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1478 341) scale(1.24)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1189 399) scale(0.47)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1477 344) scale(1.34)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1353 375) scale(0.64)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1461 342) scale(1.17)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1256 395) scale(0.73)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1358 366) scale(0.99)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1179 398) scale(0.1)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1437 340) scale(0.99)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1418 361) scale(0.99)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1213 397) scale(0.67)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1050 408) scale(0.49)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1024 408) scale(0.51)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1012 420) scale(0.35)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(953 413) scale(0.36)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(971 403) scale(0.47)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1041 401) scale(0.34)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(1020 416) scale(0.4)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(972 410) scale(0.32)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1007 410) scale(0.58)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(976 418) scale(0.53)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(990 410) scale(0.44)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(964 405) scale(0.46)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(969 411) scale(0.25)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(987 406) scale(0.45)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1011 415) scale(0.28)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1034 402) scale(0.35)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(981 416) scale(0.48)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1010 406) scale(0.45)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-rock)"
        transform="translate(1016 410) scale(0.55)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(989 411) scale(0.37)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1024 411) scale(0.45)"
        href="#coast-tree"
      />
      <use fill="var(--scene-rock)" transform="translate(986 409) scale(0.36)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(980 415) scale(0.23)" href="#coast-tree" />
      <use fill="var(--scene-rock)" transform="translate(951 407) scale(0.43)" href="#coast-tree" />
      <use
        fill="var(--scene-rock)"
        transform="translate(1031 422) scale(0.21)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1386 326) scale(0.55)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1359 322) scale(0.59)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1416 338) scale(1.19)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1330 329) scale(0.67)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1420 325) scale(1.15)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1334 327) scale(0.59)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1357 324) scale(0.82)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1388 329) scale(1.24)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1426 339) scale(0.56)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1413 323) scale(1.04)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1363 320) scale(0.74)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1415 322) scale(0.82)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1440 323) scale(1.14)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1355 323) scale(0.63)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1428 323) scale(0.96)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1356 321) scale(0.85)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1392 333) scale(1.26)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1407 339) scale(1.03)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1449 328) scale(0.75)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1390 330) scale(0.83)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1396 336) scale(0.84)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1393 323) scale(1.13)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1435 335) scale(0.81)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1448 320) scale(1.02)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1383 336) scale(0.8)"
        href="#coast-tree"
      />
      <use fill="var(--scene-coast)" transform="translate(1405 337) scale(1)" href="#coast-tree" />
      <use
        fill="var(--scene-coast)"
        transform="translate(1429 332) scale(0.75)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1420 326) scale(1.03)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1328 329) scale(1.28)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1343 328) scale(1.02)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1446 330) scale(1.14)"
        href="#coast-tree"
      />
      <use
        fill="var(--scene-coast)"
        transform="translate(1424 337) scale(0.61)"
        href="#coast-tree"
      />
      <path fill="var(--scene-rock)" d="M1156 402l122-42 162-38v165z" />
      <g>
        <path fill="var(--scene-beam)" d="M1057 204h76l21 192h-121z" />
        <path fill="var(--scene-band)" d="M1052 251h86l6 57h-99z" />
        <path fill="url(#coast-shadow)" d="M1101 207h32l21 189h-51z" />
        <path
          fill="var(--scene-ink)"
          d="M1123 210h10l21 186h-25zM1072 226h9v15h-9zM1066 269h10v16h-10zM1061 322h11v20h-11zM1061 395v-24a11 11 0 0 1 22 0v24zM1040 190h110v10l-16 13h-78l-16-13zM1061 148h68v43h-68zM1052 148l43-28 43 28v6h-86z"
        />
        <path fill="var(--scene-sun)" d="M1055 148l40-28-15 28z" />
        <path
          stroke="var(--scene-ink)"
          strokeWidth="4"
          d="M1095 122V95m-51 97v-21h14m86 21v-21h-14"
        />
        <circle cx="1095" cy="101" r="5" fill="var(--scene-ink)" />
        <path
          fill="var(--scene-beam)"
          d="M1066 156h14v31h-14zM1085 156h20v31h-20zM1110 156h14v31h-14z"
        />
        <circle cx="1095" cy="172" r="7" fill="var(--scene-sun)" />
        <path fill="var(--scene-sun)" d="M1040 195h110v5h-110z" />
      </g>
      <use href="#coast-cabin" transform="translate(1141 401) scale(1.2)" />
      <use href="#coast-cabin" transform="translate(1225 395) scale(.68)" />
      <path
        fill="var(--scene-rock)"
        d="M620 630l63-34 41-5 46-39 67-14 38-40 16-39 51-21 19-30 29 3 45-19 62 2 20-5 89 10 66-22 77 8 91-33v278z"
      />
      <path
        fill="var(--scene-coast)"
        d="M682 598l89-52 65-10 38-40 18-37 48-19 21-32 43 1 57-21 63 7-67 7-49 24-39-4-17 28-58 24 24 5-54 53 59-20-94 44-28 1-31 21 46 2-78 22zm261-102 46-49 52-17 79-13-55 19-42 7-26 26zm-52 66 135-65 34-4 65-44 39-8-39 24-46 42-64 13zm256-30 132-87 112-31-54 26-20 14-57 15-59 47z"
      />
      <path
        fill="url(#coast-hatch)"
        d="M780 549l62-14 59-76 45-18-37 34-24 40zm158-104 35-40 100-13-59 24zm73 68 36-14 72-46-43 45zM1229 469l90-37-11 18z"
      />
      <path
        d="M1110 553l55 -17 -8 11zM1244 549l83 -10 -17 9zM874 561l43 -8 -18 6zM957 560l75 -13 -21 0zM848 594l54 -14 -32 7zM1412 508l71 -3 -6 1zM817 586l47 -18 -17 12zM944 605l81 -21 -63 6zM867 564l109 -13 -73 11zM1091 559l95 -5 -88 7zM1185 552l38 -15 -3 2zM1092 557l45 -1 -4 5zM1260 547l55 -23 -36 1zM1317 546l107 -12 -62 13zM1368 551l60 -27 -34 15zM1008 574l59 -11 -38 14zM972 568l90 -3 -60 9zM1475 510l43 -19 -32 7zM929 560l31 -15 -31 15zM1253 541l29 -16 -1 13zM1224 541l25 -13 -23 8zM1089 559l50 -23 -2 12zM849 591l94 -15 -45 2zM1305 514l102 -24 -64 10zM1340 542l72 -9 -55 15zM1419 548l38 -9 -26 4zM814 580l54 -6 -54 10zM915 586l59 -18 -37 13zM1393 540l99 -24 -47 10zM1191 564l66 -13 -3 3zM1240 539l32 -7 -13 11zM1376 555l102 -9 -90 15zM808 570l73 -9 -42 2zM1114 566l29 -4 -12 13zM1393 538l84 -2 -53 5zM1325 523l92 -4 -86 13zM1136 547l34 -10 -0 2zM881 579l28 -13 -16 5zM1081 590l107 -21 -44 7zM1152 563l88 -8 -86 9zM1001 580l30 -28 -16 13zM1197 564l107 -22 -91 7zM1051 559l27 -4 -9 4zM1196 558l48 -6 -45 16zM1386 554l69 -3 -43 15zM1182 566l33 -18 -28 1z"
        fill="var(--scene-coast)"
      />
      <path fill="var(--scene-rock)" d="M0 630v-23l41-2 68 25zm380 0 31-15 79-4 43 19z" />
    </svg>
  );
}
