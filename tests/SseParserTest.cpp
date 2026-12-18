#include "ai/SseParser.h"

#include <QCoreApplication>

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    SseParser parser;
    if (!parser.feed("data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel").isEmpty())
        return 1;
    const auto first = parser.feed("lo\"}\r\n\r\ndata: {\"type\":\"response.completed\"}\n\n");
    if (first.size() != 2 || first.at(0).value(QStringLiteral("delta")).toString() != QStringLiteral("Hello")
        || first.at(1).value(QStringLiteral("type")).toString() != QStringLiteral("response.completed"))
        return 2;
    parser.reset();
    parser.feed(QByteArray(1024 * 1024 + 1, 'x'));
    return parser.overflowed() ? 0 : 3;
}
