#include "CodeEditor.h"
#include "../ui/Theme.h"

#include <QPainter>
#include <QRegularExpression>
#include <QSyntaxHighlighter>
#include <QTextBlock>
#include <QTextCharFormat>

namespace {
class EditorHighlighter final : public QSyntaxHighlighter
{
public:
    explicit EditorHighlighter(QTextDocument *document) : QSyntaxHighlighter(document)
    {
        refreshTheme();
        connect(&Theme::instance(), &Theme::changed, this, [this] { refreshTheme(); rehighlight(); });
    }

    void refreshTheme()
    {
        m_keyword.setForeground(Theme::instance().color(Theme::ColorRole::Accent));
        m_keyword.setFontWeight(QFont::DemiBold);
        m_string.setForeground(Theme::instance().color(Theme::ColorRole::Warning));
        m_comment.setForeground(Theme::instance().color(Theme::ColorRole::MutedText));
        m_number.setForeground(Theme::instance().color(Theme::ColorRole::Danger));
    }

    void highlightBlock(const QString &text) override
    {
        static const QRegularExpression keyword(QStringLiteral("\\b(class|struct|enum|return|if|else|for|while|switch|case|break|continue|const|static|void|int|bool|auto|namespace|include|def|import|from|async|await|try|catch|throw|true|false|nullptr|null|None)\\b"));
        static const QRegularExpression string(QStringLiteral("(\"[^\"]*\"|'[^']*')"));
        static const QRegularExpression number(QStringLiteral("\\b[0-9]+(?:\\.[0-9]+)?\\b"));
        const int commentStart = text.indexOf(QStringLiteral("//"));
        const int hashStart = text.indexOf(QLatin1Char('#'));
        int comment = commentStart;
        if (comment < 0 || (hashStart >= 0 && hashStart < comment)) comment = hashStart;
        const int codeLength = comment < 0 ? text.size() : comment;
        auto apply = [this, &text, codeLength](const QRegularExpression &pattern, const QTextCharFormat &format) {
            auto match = pattern.globalMatch(text.left(codeLength));
            while (match.hasNext()) {
                const auto item = match.next();
                setFormat(item.capturedStart(), item.capturedLength(), format);
            }
        };
        apply(string, m_string);
        apply(keyword, m_keyword);
        apply(number, m_number);
        if (comment >= 0) setFormat(comment, text.size() - comment, m_comment);
    }

private:
    QTextCharFormat m_keyword, m_string, m_comment, m_number;
};

class LineNumberArea final : public QWidget
{
public:
    explicit LineNumberArea(CodeEditor *editor) : QWidget(editor), m_editor(editor) {}
    QSize sizeHint() const override { return QSize(m_editor->lineNumberAreaWidth(), 0); }
protected:
    void paintEvent(QPaintEvent *event) override { m_editor->lineNumberAreaPaintEvent(event); }
private:
    CodeEditor *m_editor;
};
}

CodeEditor::CodeEditor(QWidget *parent) : QPlainTextEdit(parent), m_lineNumberArea(new LineNumberArea(this))
{
    setObjectName(QStringLiteral("CodeEditor"));
    new EditorHighlighter(document());
    connect(this, &QPlainTextEdit::blockCountChanged, this, &CodeEditor::updateLineNumberAreaWidth);
    connect(this, &QPlainTextEdit::updateRequest, this, &CodeEditor::updateLineNumberArea);
    updateLineNumberAreaWidth(0);
}

int CodeEditor::lineNumberAreaWidth() const
{
    int digits = 1;
    for (int maximum = qMax(1, blockCount()); maximum >= 10; maximum /= 10) ++digits;
    return 12 + fontMetrics().horizontalAdvance(QLatin1Char('9')) * digits;
}

void CodeEditor::updateLineNumberAreaWidth(int)
{
    setViewportMargins(lineNumberAreaWidth(), 0, 0, 0);
}

void CodeEditor::updateLineNumberArea(const QRect &rect, int dy)
{
    if (dy) m_lineNumberArea->scroll(0, dy);
    else m_lineNumberArea->update(0, rect.y(), m_lineNumberArea->width(), rect.height());
    if (rect.contains(viewport()->rect())) updateLineNumberAreaWidth(0);
}

void CodeEditor::resizeEvent(QResizeEvent *event)
{
    QPlainTextEdit::resizeEvent(event);
    const QRect contents = contentsRect();
    m_lineNumberArea->setGeometry(QRect(contents.left(), contents.top(), lineNumberAreaWidth(), contents.height()));
}

void CodeEditor::lineNumberAreaPaintEvent(QPaintEvent *event)
{
    QPainter painter(m_lineNumberArea);
    painter.fillRect(event->rect(), Theme::instance().color(Theme::ColorRole::Panel));
    QTextBlock block = firstVisibleBlock();
    int top = qRound(blockBoundingGeometry(block).translated(contentOffset()).top());
    int bottom = top + qRound(blockBoundingRect(block).height());
    painter.setPen(Theme::instance().color(Theme::ColorRole::MutedText));
    while (block.isValid() && top <= event->rect().bottom()) {
        if (block.isVisible() && bottom >= event->rect().top())
            painter.drawText(0, top, m_lineNumberArea->width() - 5, fontMetrics().height(),
                             Qt::AlignRight, QString::number(block.blockNumber() + 1));
        block = block.next();
        top = bottom;
        bottom = top + qRound(blockBoundingRect(block).height());
    }
}
