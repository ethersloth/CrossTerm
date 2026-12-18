#include "AiAssistantWidget.h"
#include "../profiles/SecretStore.h"

#include <QHBoxLayout>
#include <QInputDialog>
#include <QLabel>
#include <QLineEdit>
#include <QMessageBox>
#include <QPlainTextEdit>
#include <QPushButton>
#include <QSettings>
#include <QTextCursor>
#include <QVBoxLayout>

namespace {
const QString kApiKeyAccount = QStringLiteral("openai_api_key");
}

AiAssistantWidget::AiAssistantWidget(SecretStore *secrets, QWidget *parent)
    : QWidget(parent), m_secrets(secrets)
{
    auto *layout = new QVBoxLayout(this);
    layout->setContentsMargins(8, 8, 8, 8);
    layout->setSpacing(8);

    m_target = new QLabel(QStringLiteral("No active session"), this);
    m_target->setWordWrap(true);
    layout->addWidget(m_target);

    auto *notice = new QLabel(QStringLiteral("Only your typed prompt is sent. Terminal output and files stay local."), this);
    notice->setWordWrap(true);
    layout->addWidget(notice);

    auto *modelRow = new QHBoxLayout;
    m_model = new QLineEdit(this);
    m_model->setPlaceholderText(QStringLiteral("OpenAI model ID"));
    m_model->setText(QSettings().value(QStringLiteral("ai/model")).toString());
    modelRow->addWidget(m_model, 1);
    auto *keyButton = new QPushButton(QStringLiteral("API Key"), this);
    modelRow->addWidget(keyButton);
    connect(keyButton, &QPushButton::clicked, this, &AiAssistantWidget::saveKey);
    layout->addLayout(modelRow);

    m_output = new QPlainTextEdit(this);
    m_output->setReadOnly(true);
    m_output->setPlaceholderText(QStringLiteral("Ask about a command, error, or configuration. No commands run automatically."));
    layout->addWidget(m_output, 1);

    m_prompt = new QPlainTextEdit(this);
    m_prompt->setPlaceholderText(QStringLiteral("Type a question…"));
    m_prompt->setMaximumHeight(105);
    layout->addWidget(m_prompt);

    auto *buttons = new QHBoxLayout;
    m_ask = new QPushButton(QStringLiteral("Ask"), this);
    m_stop = new QPushButton(QStringLiteral("Stop"), this);
    m_stop->setEnabled(false);
    buttons->addWidget(m_ask);
    buttons->addWidget(m_stop);
    layout->addLayout(buttons);
    connect(m_ask, &QPushButton::clicked, this, &AiAssistantWidget::ask);
    connect(m_stop, &QPushButton::clicked, &m_client, &AiStreamClient::cancel);
    connect(&m_client, &AiStreamClient::textDelta, this, [this](const QString &delta) {
        if (m_requestSessionId == m_sessionId)
            appendText(delta);
    });
    connect(&m_client, &AiStreamClient::completed, this, [this] {
        if (m_requestSessionId == m_sessionId)
            appendText(QStringLiteral("\n[Completed]\n"));
        setBusy(false);
    });
    connect(&m_client, &AiStreamClient::failed, this, [this](const QString &message) {
        if (m_requestSessionId == m_sessionId)
            appendText(QStringLiteral("\n[%1]\n").arg(message));
        setBusy(false);
    });
}

void AiAssistantWidget::setTarget(const QString &sessionId, const QString &label)
{
    if (m_sessionId == sessionId)
        return;
    m_client.cancel();
    m_sessionId = sessionId;
    m_target->setText(label.isEmpty() ? QStringLiteral("No active session")
                                       : QStringLiteral("Target: %1").arg(label));
    m_output->clear();
    m_prompt->clear();
}

void AiAssistantWidget::saveKey()
{
    if (!m_secrets || !m_secrets->isAvailable()) {
        QMessageBox::warning(this, QStringLiteral("API Key"),
                             QStringLiteral("The system credential store is unavailable. The API key cannot be saved."));
        return;
    }
    bool accepted = false;
    const QString key = QInputDialog::getText(this, QStringLiteral("OpenAI API Key"),
                                              QStringLiteral("API key (stored in the OS credential vault):"),
                                              QLineEdit::Password, QString(), &accepted);
    if (!accepted || key.isEmpty())
        return;
    if (!m_secrets->write(kApiKeyAccount, key)) {
        QMessageBox::warning(this, QStringLiteral("API Key"),
                             QStringLiteral("Could not save the key in the OS credential vault."));
    }
}

void AiAssistantWidget::ask()
{
    if (m_client.isBusy())
        return;
    const QString prompt = m_prompt->toPlainText().trimmed();
    const QString model = m_model->text().trimmed();
    if (prompt.isEmpty() || model.isEmpty()) {
        QMessageBox::information(this, QStringLiteral("Assistant"),
                                 QStringLiteral("Enter a model ID and a question first."));
        return;
    }
    if (!m_secrets || !m_secrets->isAvailable()) {
        QMessageBox::warning(this, QStringLiteral("Assistant"),
                             QStringLiteral("The OS credential vault is unavailable."));
        return;
    }
    const std::optional<QString> key = m_secrets->read(kApiKeyAccount);
    if (!key || key->isEmpty()) {
        QMessageBox::information(this, QStringLiteral("Assistant"),
                                 QStringLiteral("Save an OpenAI API key first."));
        return;
    }
    QSettings().setValue(QStringLiteral("ai/model"), model);
    m_requestSessionId = m_sessionId;
    appendText(QStringLiteral("You: %1\nAssistant: ").arg(prompt));
    m_prompt->clear();
    setBusy(true);
    m_client.start(model, prompt, *key);
}

void AiAssistantWidget::appendText(const QString &text)
{
    QTextCursor cursor = m_output->textCursor();
    cursor.movePosition(QTextCursor::End);
    cursor.insertText(text);
    m_output->setTextCursor(cursor);
    m_output->ensureCursorVisible();
}

void AiAssistantWidget::setBusy(bool busy)
{
    m_ask->setEnabled(!busy);
    m_stop->setEnabled(busy);
}
