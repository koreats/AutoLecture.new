from pathlib import Path
import sys

SKILL_SCRIPTS = Path('/Users/aimac/.agents/skills/hwpx-pro/scripts')
sys.path.insert(0, str(SKILL_SCRIPTS))

from hwpx_builder import HwpxDoc, Para, Run, Table, Row, Cell, EmptyLine

questions = [
    {
        'num': 1,
        'section': '커뮤니티의 의미와 지역사회 개념',
        'question': '다음 중 커뮤니티(community)에 대한 설명으로 옳은 것은?',
        'options': [
            '① 일정한 지역 안에서 이루어지는 경제활동만을 의미한다.',
            '② 지역사회와 공동체의 의미를 함께 포함하는 개념이다.',
            '③ 공공기관이 제공하는 사회복지서비스만을 의미한다.',
            '④ 사회문제를 가진 사람들의 집단만을 뜻한다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 2,
        'section': '지리적 지역사회와 기능적 지역사회의 구분',
        'question': '다음 중 기능적 지역사회의 예로 볼 수 있는 것은?',
        'options': ['① 동작구', '② 서초구', '③ 사회복지사협회', '④ 특정 아파트 단지'],
        'answer': '정답: ③',
    },
    {
        'num': 3,
        'section': '지역사회의 구성요소 3가지',
        'question': '다음 중 지역사회의 구성요소로 보기 어려운 것은?',
        'options': ['① 지리적 요인', '② 기능적 요인', '③ 심리적 요인', '④ 유전적 요인'],
        'answer': '정답: ④',
    },
    {
        'num': 4,
        'section': '길버트와 스페트의 지역사회 기능',
        'question': '다음 중 길버트와 스페트가 제시한 지역사회 기능과 제도의 연결로 옳은 것은?',
        'options': ['① 사회화 기능 - 경제제도', '② 사회통제 기능 - 정치제도', '③ 사회통합 기능 - 가족제도', '④ 상부상조 기능 - 교육제도'],
        'answer': '정답: ②',
    },
    {
        'num': 5,
        'section': '지역사회복지와 지역사회복지실천의 차이',
        'question': '다음 중 지역사회복지실천에 대한 설명으로 가장 적절한 것은?',
        'options': [
            '① 지역사회 전체의 복지를 실현하기 위한 모든 사회적 노력을 뜻한다.',
            '② 지역사회의 욕구와 문제를 해결하기 위해 사회복지사가 자원과 실천기술을 활용하여 개입하는 활동이다.',
            '③ 국가가 수행하는 공공복지정책만을 의미한다.',
            '④ 시설보호 중심의 보호활동만을 말한다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 6,
        'section': '지역사회복지 실천의 핵심 가치',
        'question': '다음 중 지역사회복지 실천에서 중요하게 강조되는 가치로 보기 어려운 것은?',
        'options': ['① 주민참여', '② 자원동원', '③ 조직화', '④ 강제동원'],
        'answer': '정답: ④',
    },
    {
        'num': 7,
        'section': '정상화와 탈시설화의 개념',
        'question': '다음 중 정상화에 대한 설명으로 옳은 것은?',
        'options': [
            '① 돌봄이 필요한 사람을 시설에 장기간 보호하는 것을 의미한다.',
            '② 특별한 욕구를 가진 사람도 가능한 한 일반적인 생활에 가깝게 살아가도록 하는 것이다.',
            '③ 서비스를 받지 않고 스스로 해결하도록 방치하는 것이다.',
            '④ 지역사회 문제를 국가가 직접 통제하는 것이다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 8,
        'section': '사회체계이론·갈등이론·생태체계이론의 구분',
        'question': '다음 설명에 해당하는 이론은 무엇인가? “갈등은 사회의 본질적인 현상이며, 사회변화의 원동력이 될 수 있다.”',
        'options': ['① 사회체계이론', '② 갈등이론', '③ 생태체계이론', '④ 사회자본이론'],
        'answer': '정답: ②',
    },
    {
        'num': 9,
        'section': '사회적 교환이론과 사회자본이론의 차이',
        'question': '다음 중 사회자본이론에 대한 설명으로 가장 적절한 것은?',
        'options': [
            '① 인간관계를 비용과 보상의 교환관계로 본다.',
            '② 인간은 최대의 이익을 추구하는 존재라고 본다.',
            '③ 사회관계망, 신뢰, 상호호혜성을 중요한 자원으로 본다.',
            '④ 사회의 변화는 갈등과 대립을 통해 이루어진다고 본다.',
        ],
        'answer': '정답: ③',
    },
    {
        'num': 10,
        'section': '지역사회보호와 시설보호의 차이',
        'question': '다음 중 지역사회보호에 대한 설명으로 옳은 것은?',
        'options': [
            '① 돌봄이 필요한 사람이 시설 안에서 생활하며 보호를 받는 것이다.',
            '② 취약계층이 지역사회 안에서 생활하면서 필요한 서비스를 제공받는 것이다.',
            '③ 공공기관에서만 제공하는 서비스를 의미한다.',
            '④ 지역사회 문제를 조사하는 활동을 의미한다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 11,
        'section': '엘리자베스 구빈법의 지역사회복지적 의미',
        'question': '다음 중 엘리자베스 구빈법의 지역사회복지적 의미로 가장 적절한 것은?',
        'options': [
            '① 빈민 구제를 전적으로 민간 자선에 맡겼다.',
            '② 교구 단위로 요보호대상자를 보호하게 했다는 점에서 지역사회복지의 역사적 기원으로 볼 수 있다.',
            '③ 시설보호를 전면 폐지하였다.',
            '④ 사회복지기관협의회의 설립 근거가 되었다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 12,
        'section': '길버트법과 원외구호의 전환',
        'question': '다음 중 길버트법의 의의로 가장 적절한 것은?',
        'options': [
            '① 시설 수용 중심의 보호를 강화하였다.',
            '② 지역사회보호 개념을 처음으로 법제화하였다.',
            '③ 원외구호를 인정함으로써 시설 중심 보호에서 전환하는 계기가 되었다.',
            '④ 민간 자선조직을 제도적으로 통합하였다.',
        ],
        'answer': '정답: ③',
    },
    {
        'num': 13,
        'section': '자선조직협회와 인보관의 차이',
        'question': '다음 중 자선조직협회와 인보관의 차이를 바르게 설명한 것은?',
        'options': [
            '① 자선조직협회는 빈곤의 원인을 환경에서, 인보관은 개인에게서 찾았다.',
            '② 자선조직협회는 빈곤의 원인을 개인에게서, 인보관은 환경에서 더 찾았다.',
            '③ 두 조직은 빈곤의 원인을 동일하게 보았다.',
            '④ 인보관은 중복구호 방지와 민간단체 조정이 핵심이었다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 14,
        'section': '미국 지역사회복지 발전의 특징',
        'question': '다음 중 미국 지역사회복지 발전의 특징으로 옳은 것은?',
        'options': [
            '① 영국보다 법과 제도 중심으로 먼저 발전하였다.',
            '② 초기부터 지역사회보호와 커뮤니티 케어 중심으로 발전하였다.',
            '③ 빈곤을 개인의 문제로 보는 경향이 강하여 법·제도보다 실천방법론이 더 발전하였다.',
            '④ 국가 책임보다 전통적 공동체만을 강조하여 제도 발전이 이루어지지 않았다.',
        ],
        'answer': '정답: ③',
    },
    {
        'num': 15,
        'section': '한국 전통사회의 상부상조 관행과 지역사회복지',
        'question': '다음 중 한국 전통사회의 상부상조 관행으로 볼 수 없는 것은?',
        'options': ['① 두레', '② 품앗이', '③ 계', '④ 케이스워크'],
        'answer': '정답: ④',
    },
    {
        'num': 16,
        'section': '로스만의 지역사회복지 실천모델 A·B·C',
        'question': '다음 중 로스만의 실천모델을 바르게 연결한 것은?',
        'options': [
            '① 모델 A - 사회행동모델 / 모델 B - 지역사회개발모델 / 모델 C - 사회계획모델',
            '② 모델 A - 지역사회개발모델 / 모델 B - 사회계획모델 / 모델 C - 사회행동모델',
            '③ 모델 A - 사회계획모델 / 모델 B - 사회행동모델 / 모델 C - 지역사회개발모델',
            '④ 모델 A - 지역사회개발모델 / 모델 B - 사회행동모델 / 모델 C - 사회계획모델',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 17,
        'section': '지역사회개발모델의 특징과 주민참여',
        'question': '다음 중 지역사회개발모델의 특징으로 가장 적절한 것은?',
        'options': [
            '① 전문가가 자료를 수집·분석하고 직접 계획을 수립하여 문제를 해결하는 모델이다.',
            '② 주민의 자조정신, 주민참여, 민주적 절차, 토착적 지도자 개발을 중요하게 보는 모델이다.',
            '③ 갈등과 대결을 통해 사회정의와 정치적 공평성을 추구하는 모델이다.',
            '④ 후원자가 전적인 결정권을 가지는 모델이다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 18,
        'section': '사회계획모델의 특징과 전문가 역할',
        'question': '다음 중 사회계획모델에 대한 설명으로 옳은 것은?',
        'options': [
            '① 과정 중심의 목표를 가지며 주민참여 그 자체를 가장 중요하게 본다.',
            '② 억압받는 주민의 집합행동을 통해 제도 변화를 추구한다.',
            '③ 전문가가 자료와 분석을 바탕으로 합리적 계획을 세워 문제를 해결하는 모델이다.',
            '④ 주민조직의 형성과 토착적 지도자의 발굴을 핵심으로 한다.',
        ],
        'answer': '정답: ③',
    },
    {
        'num': 19,
        'section': '사회행동모델의 특징과 사회정의',
        'question': '다음 중 사회행동모델의 설명으로 가장 적절한 것은?',
        'options': [
            '① 주민의 자발적 협동과 합의를 통해 문제를 해결하는 데 초점을 둔다.',
            '② 사회정의와 정치적 공평성을 위해 항의, 시위, 협상 등의 직접행동을 활용한다.',
            '③ 전문가의 조사와 분석만으로 지역사회문제를 해결하고자 한다.',
            '④ 클라이언트를 주로 소비자의 입장에서 본다.',
        ],
        'answer': '정답: ②',
    },
    {
        'num': 20,
        'section': '테일러·로버츠 및 웨일·겜블 모델의 확장 이해',
        'question': '다음 중 테일러와 로버츠의 모델에서 새롭게 추가된 모델은 무엇인가?',
        'options': ['① 지역사회 연계', '② 사회행동모델', '③ 사회계획모델', '④ 지역사회개발모델'],
        'answer': '정답: ①',
    },
]

answer_rows = [
    ['1', '②', '2', '③', '3', '④', '4', '②'],
    ['5', '②', '6', '④', '7', '②', '8', '②'],
    ['9', '③', '10', '②', '11', '②', '12', '③'],
    ['13', '②', '14', '③', '15', '④', '16', '②'],
    ['17', '②', '18', '③', '19', '②', '20', '①'],
]

children = []

children.append(Para(children=[Run('지역사회복지론 과제1', size=22, bold=True, color='#2E74B5', font='gothic')], align='CENTER', spacing_after=150))
children.append(Para(children=[Run('객관식 20문항 최종 제출본', size=12, color='#666666', font='gothic')], align='CENTER', spacing_after=400))

children.append(Table(
    column_widths=[7000, 14260, 7000, 14260],
    rows=[
        Row(children=[
            Cell(children=[Para(children=[Run('과제명', bold=True, font='gothic')], align='CENTER')], fill='#D9EAF7'),
            Cell(children=[Para(children=[Run('지역사회복지론 과제1')])]),
            Cell(children=[Para(children=[Run('형식', bold=True, font='gothic')], align='CENTER')], fill='#D9EAF7'),
            Cell(children=[Para(children=[Run('객관식 20문항 출제(정답 포함)')])]),
        ]),
        Row(children=[
            Cell(children=[Para(children=[Run('출제범위', bold=True, font='gothic')], align='CENTER')], fill='#D9EAF7'),
            Cell(children=[Para(children=[Run('1주차 ~ 4주차')])], col_span=3),
            Cell(children=[]),
            Cell(children=[]),
        ]),
    ]
))
children.append(EmptyLine())
children.append(Para(children=[Run('문항', size=15, bold=True, font='gothic')], spacing_before=120, spacing_after=120))

for q in questions:
    children.append(Table(
        column_widths=[3500, 39020],
        rows=[
            Row(height=1400, children=[
                Cell(children=[Para(children=[Run(str(q['num']), size=12, bold=True, color='#FFFFFF', font='gothic')], align='CENTER')], fill='#4472C4', border_type='NONE'),
                Cell(children=[Para(children=[Run(q['section'], size=12, bold=True, font='gothic')])], fill='#F2F2F2'),
            ])
        ]
    ))
    children.append(Para(children=[Run(q['question'], size=11, bold=True)], spacing_before=80, spacing_after=80))
    for opt in q['options']:
        children.append(Para(children=[Run(opt, size=10.5)], margin_left=900, line_spacing=145))
    children.append(Para(children=[Run(q['answer'], size=10.5, bold=True, color='#C00000', font='gothic')], margin_left=900, spacing_before=80, spacing_after=140))

children.append(EmptyLine())
children.append(Para(children=[Run('정답표', size=15, bold=True, font='gothic')], spacing_before=200, spacing_after=120))

answer_table_rows = [
    Row(header=True, children=[
        Cell(children=[Para(children=[Run('문항', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('정답', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('문항', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('정답', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('문항', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('정답', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('문항', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
        Cell(children=[Para(children=[Run('정답', bold=True, font='gothic')], align='CENTER')], fill='#E2EFDA'),
    ])
]

for row in answer_rows:
    answer_table_rows.append(Row(children=[
        Cell(children=[Para(children=[Run(row[0])], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[1], bold=True, color='#2E74B5', font='gothic')], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[2])], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[3], bold=True, color='#2E74B5', font='gothic')], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[4])], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[5], bold=True, color='#2E74B5', font='gothic')], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[6])], align='CENTER')]),
        Cell(children=[Para(children=[Run(row[7], bold=True, color='#2E74B5', font='gothic')], align='CENTER')]),
    ]))

children.append(Table(column_widths=[3500, 6000, 3500, 6000, 3500, 6000, 3500, 6520], rows=answer_table_rows))

doc = HwpxDoc(
    title='지역사회복지론 과제1 최종 제출본',
    creator='OpenClaw',
    children=children,
)

doc.save('/Volumes/ex_ssd/Projects/autolecture/output/지역사회복지론_과제1_최종제출본.hwpx')
print('saved')
