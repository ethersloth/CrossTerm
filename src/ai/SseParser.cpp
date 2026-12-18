#include "SseParser.h"

#include <QJsonDocument>

QList<QJsonObject> SseParser::feed(const QByteArray &chunk)
{
    constexpr qsizetype maxPending = 1024 * 1024;
    QList<QJsonObject> events;
    if (m_overflowed)
        return events;
    m_pending += chunk;
    m_pending.replace("\r\n", "\n");
    if (m_pending.size() > maxPending) {
        m_pending.clear();
        m_overflowed = true;
        return events;
    }

    qsizetype end = 0;
    while ((end = m_pending.indexOf("\n\n")) >= 0) {
        const QByteArray frame = m_pending.left(end);
        m_pending.remove(0, end + 2);
        QByteArray data;
        for (const QByteArray &line : frame.split('\n')) {
            if (line.startsWith("data:")) {
                if (!data.isEmpty())
                    data += '\n';
                data += line.mid(5).trimmed();
            }
        }
        if (data.isEmpty() || data == "[DONE]")
            continue;
        const QJsonDocument document = QJsonDocument::fromJson(data);
        if (document.isObject())
            events.append(document.object());
    }
    return events;
}

void SseParser::reset()
{
    m_pending.clear();
    m_overflowed = false;
}
